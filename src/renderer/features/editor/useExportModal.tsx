import type { EpisodeReviewInput } from "@shared/dialogue-listening";
import { captureWorkspaceReply } from "../../store/studio-session";
import { useEffect, useMemo, useState } from "react";

import type { ExportMode, ExportPreflightReport } from "@shared/ipc-contract";
import type { EpisodeExportReadiness } from "@shared/media-selection";
import type { HardwareEncoderPreference } from "@shared/types/v24-cinematics";
import { computeEpisodeExportSnapshotDigest, deriveEpisodeDeliveryEligibility, isExportQcReportCurrent } from "@shared/studio-truth";

import { getDesktopClient } from "../../lib/desktop-client";
import { saveCurrentExportOptions } from "../../store/save-current-export-options";
import { useExportV3Store } from "../../store/useExportV3Store";
import { useStudioStore } from "../../store/useStudioStore";

import { deriveExportModalStatus } from "./export-modal-status";
import { useProjectExportOptions } from "./useProjectExportOptions";

export function useExportModal({ readiness }: { readiness: EpisodeExportReadiness }) {
  const reply = captureWorkspaceReply();
  const workspace = useStudioStore((s) => s.workspace);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const open = useStudioStore((s) => s.exportModalOpen);
  const setOpen = useStudioStore((s) => s.setExportModalOpen);
  const ffmpegStatus = useStudioStore((s) => s.ffmpegStatus);
  const exporting = useStudioStore((s) => s.exporting);
  const exportProgress = useStudioStore((s) => s.exportProgress);
  const lastExportResult = useStudioStore((s) => s.lastExportResult);
  const exportCurrentEpisode = useStudioStore((s) => s.exportCurrentEpisode);
  const showToast = useStudioStore((s) => s.showToast);
  const revealPath = useStudioStore((s) => s.revealPath);
  const selectShot = useStudioStore((s) => s.selectShot);
  const setStage = useStudioStore((s) => s.setStage);

  const [preflight, setPreflight] = useState<ExportPreflightReport | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [finalizedDurationSec, setFinalizedDurationSec] = useState<number | null>(null);
  const [canceling, setCanceling] = useState(false);
  const [runQc, setRunQc] = useState(true);
  const [exportMode, setExportMode] = useState<ExportMode>("formal");
  const [encoderPreference, setEncoderPreference] = useState<HardwareEncoderPreference>("auto");
  const [signingOff, setSigningOff] = useState(false);
  const [signOffNote, setSignOffNote] = useState<string | null>(null);
  const [savingOptions, setSavingOptions] = useState(false);

  const {
    record: optionsRecord,
    loading: optionsLoading,
    error: optionsError,
  } = useProjectExportOptions(open && workspace ? workspace.project.id : null);
  const aigcLabeling = useExportV3Store((s) => s.aigcLabeling);
  const aigcLabelText = useExportV3Store((s) => s.aigcLabelText);
  const autoRoomTone = useExportV3Store((s) => s.autoRoomTone);

  useEffect(() => {
    if (optionsRecord) {
      setEncoderPreference(optionsRecord.options.encoderPreference);
    }
  }, [optionsRecord?.revision, optionsRecord?.contentSha256]);

  const optionsDirty = Boolean(
    optionsRecord &&
      (optionsRecord.options.aigcLabeling !== aigcLabeling ||
        optionsRecord.options.aigcLabelText !== aigcLabelText ||
        optionsRecord.options.autoRoomTone !== autoRoomTone ||
        optionsRecord.options.encoderPreference !== encoderPreference),
  );

  const episodeId = activeEpisodeId ?? workspace?.episodes[0]?.id ?? null;

  const liveSnapshotDigest = useMemo(
    () => (workspace && episodeId ? computeEpisodeExportSnapshotDigest(workspace, episodeId) : null),
    [workspace, episodeId],
  );
  const isHumanSignedOff = Boolean(
    episodeId &&
      liveSnapshotDigest &&
      workspace?.signedOffEpisodeDigests?.[episodeId] === liveSnapshotDigest,
  );
  const deliveryTruth = useMemo(
    () =>
      workspace && episodeId
        ? deriveEpisodeDeliveryEligibility({
            workspace,
            episodeId,
            qcReport: lastExportResult?.qcReport ?? null,
          })
        : null,
    [workspace, episodeId, lastExportResult?.qcReport],
  );

  useEffect(() => {
    if (deliveryTruth && !deliveryTruth.canFormalDeliver && deliveryTruth.canPreviewExport) {
      setExportMode("preview");
    } else if (deliveryTruth?.canFormalDeliver) {
      setExportMode("formal");
    }
    setSignOffNote(null);
  }, [deliveryTruth?.canFormalDeliver, deliveryTruth?.canPreviewExport, open, episodeId]);

  useEffect(() => {
    if (!open || !workspace || !episodeId) {
      setPreflight(null);
      setFinalizedDurationSec(null);
      return;
    }
    let cancelled = false;
    const client = getDesktopClient();
    setPreflightLoading(true);
    void client
      .preflightExportEpisode({ projectId: workspace.project.id, episodeId })
      .then((report) => {
        if (!cancelled) setPreflight(report);
      })
      .catch(() => {
        if (!cancelled) setPreflight(null);
      })
      .finally(() => {
        if (!cancelled) setPreflightLoading(false);
      });
    void client
      .getEpisodePreviewTimeline({ projectId: workspace.project.id, episodeId })
      .then((res) => {
        if (!cancelled) {
          setFinalizedDurationSec(res.ok ? Number(res.timeline.totalDurationSec.toFixed(2)) : null);
        }
      })
      .catch(() => {
        if (!cancelled) setFinalizedDurationSec(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, workspace?.project.id, episodeId, liveSnapshotDigest]);

  useEffect(() => {
    if (!exporting) setCanceling(false);
  }, [exporting]);

  const ffReady = ffmpegStatus?.available ?? true;
  const preflightBlocking = preflight && !preflight.ok ? preflight.blockingIssues : [];
  const preflightWarnings = preflight?.warnings ?? [];
  const {
    hardFormalIssues, unvoicedFormalIssues, formalBlockedByPlaceholder,
    formalHardBlocked, hardBlocked, blocked, badge: preflightBadge,
  } = deriveExportModalStatus({
    exportMode, ffReady, preflightLoading, preflightBlocking, preflightWarnings,
    readiness, deliveryTruth, isHumanSignedOff,
  });
  const qcReport = lastExportResult?.qcReport;
  const qcIsStale = Boolean(
    qcReport && liveSnapshotDigest && !isExportQcReportCurrent(qcReport, liveSnapshotDigest),
  );

  async function handleSignOffEpisode(input: EpisodeReviewInput) {
    if (!workspace || !episodeId || signingOff) return;
    setSigningOff(true);
    setSignOffNote(null);
    try {
      const res = await getDesktopClient().signOffEpisodeReview(input);
      if (res.ok && res.workspace) {
        if (!reply.apply(res.workspace)) return;
      }
      setSignOffNote(res.message);
    } catch (err) {
      setSignOffNote(`确认审片失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSigningOff(false);
    }
  }

  async function handleSaveProjectOptions(): Promise<boolean> {
    if (!workspace) return false;
    setSavingOptions(true);
    try {
      const saved = await saveCurrentExportOptions(workspace.project.id, encoderPreference);
      showToast(`已保存项目输出方案 v${saved.revision}（批量与单集导出共用）`);
      return true;
    } catch (err) {
      showToast(`保存输出方案失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      setSavingOptions(false);
    }
  }

  async function handleConfirmExport() {
    if (!workspace) return;
    if (optionsDirty) {
      const ok = await handleSaveProjectOptions();
      if (!ok) return;
    }
    if (!reply.active() || useStudioStore.getState().activeEpisodeId !== episodeId) return;
    await exportCurrentEpisode({
      runQc: exportMode === "formal" ? true : runQc,
      exportMode,
      encoderPreference,
    });
  }

  async function handleCancelExport() {
    setCanceling(true);
    await getDesktopClient().cancelEpisodeExport();
  }

  function handleLocateShot(shotId: string) {
    setOpen(false);
    if (shotId === "__script_stale__") { void setStage("script"); return; }
    selectShot(shotId);
    void setStage("storyboard");
  }
  return {
    readiness, workspace, open, setOpen, ffmpegStatus, exporting, exportProgress,
    lastExportResult, revealPath, preflightLoading, finalizedDurationSec, canceling, runQc,
    setRunQc, exportMode, setExportMode, encoderPreference, setEncoderPreference, signingOff,
    signOffNote, savingOptions, optionsRecord, optionsLoading, optionsError, optionsDirty,
    episodeId, isHumanSignedOff, deliveryTruth, ffReady, preflightBlocking, preflightWarnings,
    hardFormalIssues, unvoicedFormalIssues, formalBlockedByPlaceholder, formalHardBlocked,
    hardBlocked, blocked, preflightBadge, qcReport, qcIsStale, handleSignOffEpisode,
    handleSaveProjectOptions, handleConfirmExport, handleCancelExport, handleLocateShot,
  };
}
