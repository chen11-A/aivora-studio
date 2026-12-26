import { useEffect, useMemo, useRef, useState } from "react";

import { runZeroTokenContinuityLint } from "@shared/continuity-linter";
import { resolveActiveVisualTake, resolveConfirmedFirstFrameTake, resolveShotTrimWindow } from "@shared/media-selection";
import { resolveShotSeamState } from "@shared/shot-seam-helpers";
import type { AuxiliaryActionPreview } from "@shared/types/auxiliary-approval";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import type { ShotVisualReviewRecordView } from "@shared/types/v33-export-ipc";
import { usesOmniVideo, videoQuality } from "@shared/video-quality";
import { computeVisualReviewInputDigest } from "@shared/visual-review-digest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { isCurrentStudioSession, studioSessionToken, useStudioStore } from "../../store/useStudioStore";

type LocalVisualNote = {
  key: string;
  inputDigest: string;
  score: number | null;
  issues: string[];
  summary: string;
  sampleTimesSec: number[];
  coverage?: ShotVisualReviewRecordView["coverage"];
};

export function useShotV3ActionsPanel({
  workspace,
  shot,
}: {
  workspace: ProjectWorkspace;
  shot: Shot;
}) {
  const showToast = useStudioStore((s) => s.showToast);
  const editShot = useStudioStore((s) => s.editShot);
  const modelCenter = useStudioStore((s) => s.modelCenter);
  const omni = usesOmniVideo(modelCenter, shot.modelOverride?.video);
  const draft = videoQuality(omni, shot.modelOverride?.draftQuality) === "draft";

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [visualNote, setVisualNote] = useState<LocalVisualNote | null>(null);
  const [persistedReview, setPersistedReview] = useState<{
    record: ShotVisualReviewRecordView;
    isStale: boolean;
    staleReason: string | null;
  } | null>(null);
  const [inpaintOpen, setInpaintOpen] = useState(false);
  const [reviewPlaybackOpen, setReviewPlaybackOpen] = useState(false);
  const [reviewApproval, setReviewApproval] = useState<{
    preview: AuxiliaryActionPreview;
    observationOnly: boolean;
    key: string;
  } | null>(null);
  const [syncPreview, setSyncPreview] = useState<{
    oldDurationSec: number;
    newDurationSec: number;
    autoTrimmedOutSec?: number;
    timingBasis?: string;
    speechTakeId: string;
    speechDurationSec: number;
    visualTakeId: string | null;
    visualDurationSec: number | null;
    updatedAt: string;
  } | null>(null);
  const [retakeIn, setRetakeIn] = useState(0);
  const [retakeOut, setRetakeOut] = useState(Math.min(shot.durationSec, 1.5));

  const [specRevision, setSpecRevision] = useState(0);
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== workspace.project.id) return;
      setVisualNote(null);
      setPersistedReview(null);
      setReviewApproval(null);
      setSpecRevision(v => v + 1);
    };
    window.addEventListener("aivora:visual-spec-changed", changed);
    return () => window.removeEventListener("aivora:visual-spec-changed", changed);
  }, [workspace.project.id]);
  const visualKey = JSON.stringify([
    specRevision,
    workspace.project.id,
    shot,
    workspace.takes.filter((take) => take.shotId === shot.id),
    workspace.assets,
  ]);
  const liveDigest = useMemo(
    () => computeVisualReviewInputDigest(workspace, shot.id, modelCenter),
    [workspace, shot.id, modelCenter],
  );
  const currentKey = useRef(visualKey);
  const requestSequence = useRef(0);
  currentKey.current = visualKey;

  // A recut keeps the last observation visible as stale. A different take must not inherit it.
  useEffect(() => {
    setVisualNote(null);
    setPersistedReview(null);
  }, [workspace.project.id, shot.id, shot.selectedVideoTakeId, shot.selectedImageTakeId]);

  useEffect(() => {
    requestSequence.current += 1;
    setBusyKey(null);
    setInpaintOpen(false);
    setReviewPlaybackOpen(false);
    setReviewApproval(null);
    setSyncPreview(null);
    setRetakeIn(0);
    setRetakeOut(Math.min(shot.durationSec, 1.5));
  }, [workspace.project.id, shot.id, shot.selectedVideoTakeId, shot.selectedImageTakeId, shot.trimInSec, shot.trimOutSec]);

  // Hydrate persisted visual review record and check digest freshness on mount / shot edits
  useEffect(() => {
    let cancelled = false;
    const session = studioSessionToken();
    const projectId = workspace.project.id;
    void getDesktopClient()
      .getShotVisualReview({ projectId, shotId: shot.id })
      .then((res) => {
        if (cancelled || !isCurrentStudioSession(session, projectId)) return;
        if (res.ok && res.record) {
          setPersistedReview({
            record: res.record,
            isStale: res.isStale,
            staleReason: res.staleReason,
          });
        } else {
          setPersistedReview(null);
        }
      })
      .catch(() => {
        if (!cancelled) setPersistedReview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [workspace.project.id, shot.id, liveDigest, specRevision]);

  const epShots = useMemo(
    () =>
      workspace.shots
        .filter((s) => s.episodeId === shot.episodeId)
        .sort((a, b) => a.orderIndex - b.orderIndex),
    [workspace.shots, shot.episodeId],
  );
  const lintIssues = useMemo(
    () =>
      runZeroTokenContinuityLint({
        shots: epShots,
        stylePreset: workspace.project.stylePreset,
      }).filter((i) => i.shotId === shot.id),
    [epShots, workspace.project.stylePreset, shot.id],
  );

  const client = getDesktopClient();
  const firstFrameTake = resolveConfirmedFirstFrameTake(shot, workspace.takes);
  const firstFrameUrl = firstFrameTake
    ? client.mediaUrl(workspace.project.id, firstFrameTake.mediaPath)
    : null;
  const visualTake = resolveActiveVisualTake(shot, workspace.takes);
  const reviewVideoUrl =
    visualTake?.kind === "video"
      ? client.mediaUrl(workspace.project.id, visualTake.mediaPath)
      : null;
  const reviewWindow = resolveShotTrimWindow(shot);

  const legacyQcReport = resolveShotSeamState(shot)?.visualQcReport ?? null;
  const activeReviewNote = useMemo(() => {
    if (visualNote) {
      const stale = Boolean(
        (visualNote.inputDigest && liveDigest && visualNote.inputDigest.split(":")[0] !== liveDigest) ||
          visualNote.key !== visualKey,
      );
      return {
        score: visualNote.score,
        issues: visualNote.issues,
        summary: visualNote.summary,
        sampleTimesSec: visualNote.sampleTimesSec, coverage: visualNote.coverage,
        stale,
        staleReason: stale
          ? "视觉审片已过期：镜头内容、选中素材、裁点或模型配置已变化，请重新审片。"
          : null,
      };
    }
    if (persistedReview) {
      const digestMismatch = Boolean(
        liveDigest &&
          (!persistedReview.record.inputDigest ||
            persistedReview.record.inputDigest.split(":")[0] !== liveDigest),
      );
      const stale = persistedReview.isStale || digestMismatch;
      return {
        score: persistedReview.record.score,
        issues: persistedReview.record.issues,
        summary: persistedReview.record.summary,
        sampleTimesSec: persistedReview.record.sampleTimesSec, coverage: persistedReview.record.coverage,
        stale,
        staleReason: stale
          ? persistedReview.staleReason ??
            "视觉审片已过期：镜头内容、选中素材、裁点或模型配置已变化，请重新审片。"
          : null,
      };
    }
    if (legacyQcReport) {
      return {
        score: null,
        issues: legacyQcReport.issues ?? [],
        summary: legacyQcReport.summary ?? "",
        sampleTimesSec: [], coverage: undefined,
        stale: true,
        staleReason: "旧版审片结果已过期（缺少当前版本摘要绑定），请重新审片。",
      };
    }
    return null;
  }, [visualNote, persistedReview, legacyQcReport, liveDigest, visualKey]);

  async function runAction(
    key: string,
    fn: () => Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>,
  ) {
    const session = studioSessionToken();
    const projectId = workspace.project.id;
    const requestId = ++requestSequence.current;
    setBusyKey(key);
    try {
      const res = await fn();
      if (!isCurrentStudioSession(session, projectId)) return;
      if (res.ok && res.workspace) useStudioStore.getState().applyIncomingWorkspace(res.workspace);
      showToast(res.message);
    } catch (err) {
      if (isCurrentStudioSession(session, projectId)) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) {
        setBusyKey(null);
      }
    }
  }

  async function handleVisualReview(approvalId?: string, observationOnly = false) {
    const session = studioSessionToken();
    const projectId = workspace.project.id;
    const requestKey = currentKey.current;
    const requestDigest = liveDigest;
    const requestId = ++requestSequence.current;
    setBusyKey("vlm");
    try {
      const res = (
        approvalId
          ? await client.inspectShotVisualsV33({
              ...(observationOnly ? { observationOnly: true } : {}),
              projectId: workspace.project.id,
              shotId: shot.id,
              approvalId,
            })
          : await client.inspectShotVisuals({
              projectId: workspace.project.id,
              shotId: shot.id,
            })
      ) as Awaited<ReturnType<typeof client.inspectShotVisualsV33>>;
      if (requestSequence.current !== requestId || !isCurrentStudioSession(session, projectId) || currentKey.current !== requestKey) return;
      if (res.ok) {
        const effectiveDigest = res.inputDigest || requestDigest;
        setVisualNote({
          key: requestKey,
          inputDigest: effectiveDigest,
          score: res.score ?? null,
          issues: res.issues ?? [],
          summary: res.noteText ?? res.message,
          sampleTimesSec: res.sampleTimesSec ?? [], coverage: res.coverage,
        });
        setPersistedReview({
          record: {
            projectId,
            shotId: shot.id,
            inputDigest: effectiveDigest,
            sampleTimesSec: res.sampleTimesSec ?? [], coverage: res.coverage,
            trimInSec: res.trimInSec ?? reviewWindow.trimInSec,
            trimOutSec: res.trimOutSec ?? reviewWindow.trimOutSec,
            localOnly: Boolean(res.localOnly),
            providerLabel: res.providerLabel ?? null,
            score: res.score ?? null,
            issues: res.issues ?? [],
            summary: res.noteText ?? res.message,
            checkedAt: res.visualQcReport?.checkedAt ?? new Date().toISOString(),
          },
          isStale: false,
          staleReason: null,
        });
      }
      showToast(res.message);
    } catch (err) {
      if (requestSequence.current === requestId && isCurrentStudioSession(session, projectId) && currentKey.current === requestKey) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) {
        setBusyKey(null);
      }
    }
  }

  async function prepareVisualReview(observationOnly = true) {
    const key = currentKey.current;
    const projectId = workspace.project.id;
    const session = studioSessionToken();
    const requestId = ++requestSequence.current;
    setBusyKey("prepare-vlm");
    try {
      const result = await client.prepareAuxiliaryAction({
        kind: "visual",
        ...(observationOnly ? { observationOnly: true } : {}),
        projectId,
        shotId: shot.id,
      });
      if (requestSequence.current !== requestId || !isCurrentStudioSession(session, projectId) || key !== currentKey.current) return;
      if (result.ok) {
        setReviewApproval({ preview: result.preview, key, observationOnly });
      } else {
        showToast(result.message);
      }
    } catch (error) {
      if (requestSequence.current === requestId && key === currentKey.current && isCurrentStudioSession(session, projectId)) {
        showToast(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (requestSequence.current === requestId && isCurrentStudioSession(session, projectId)) setBusyKey(null);
    }
  }

  async function previewSync() {
    const session = studioSessionToken();
    const key = currentKey.current;
    const projectId = workspace.project.id;
    const requestId = ++requestSequence.current;
    setBusyKey("sync");
    try {
      const res = await client.syncShotDurationsToSpeech({
        projectId,
        episodeId: shot.episodeId,
        shotId: shot.id,
        dryRun: true,
      });
      if (!isCurrentStudioSession(session, projectId) || currentKey.current !== key) return;
      const change = res.ok ? res.changes[0] : undefined;
      setSyncPreview(change ? { ...change, updatedAt: shot.updatedAt } : null);
      if (!change) showToast(res.message);
    } catch (err) {
      if (isCurrentStudioSession(session, projectId) && currentKey.current === key) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) {
        setBusyKey(null);
      }
    }
  }

  async function confirmSync() {
    if (!syncPreview) return;
    const session = studioSessionToken();
    const projectId = workspace.project.id;
    const key = currentKey.current;
    const requestId = ++requestSequence.current;
    setBusyKey("sync");
    try {
      const res = await client.syncShotDurationsToSpeech({
        projectId,
        episodeId: shot.episodeId,
        shotId: shot.id,
        expectedTimingBasis: syncPreview.timingBasis,
        expectedShotUpdatedAt: syncPreview.updatedAt,
        expectedSpeechTakeId: syncPreview.speechTakeId,
        expectedSpeechDurationSec: syncPreview.speechDurationSec,
        expectedVisualTakeId: syncPreview.visualTakeId,
        expectedVisualDurationSec: syncPreview.visualDurationSec,
      });
      if (!isCurrentStudioSession(session, projectId)) return;
      if (res.ok && res.workspace && res.changes.length) {
        const updated = res.workspace.shots.find((item) => item.id === shot.id);
        if (updated) {
          useEditHistoryStore.getState().recordShotPatch({
            projectId,
            prevShot: shot,
            patch: {
              shotId: shot.id,
              durationSec: updated.durationSec,
              trimOutSec: updated.trimOutSec,
            },
            label: "按配音对齐本镜时长",
          });
        }
        useStudioStore.getState().applyIncomingWorkspace(res.workspace);
      }
      if (currentKey.current === key) setSyncPreview(null);
      showToast(res.message);
    } catch (err) {
      if (isCurrentStudioSession(session, projectId)) {
        showToast(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isCurrentStudioSession(session, projectId) && requestSequence.current === requestId) {
        setBusyKey(null);
      }
    }
  }
  return {
    workspace, shot, editShot, omni, draft, busyKey, inpaintOpen, setInpaintOpen,
    reviewPlaybackOpen, setReviewPlaybackOpen, reviewApproval, setReviewApproval, syncPreview,
    setSyncPreview, retakeIn, setRetakeIn, retakeOut, setRetakeOut, visualKey, lintIssues, client,
    firstFrameTake, firstFrameUrl, visualTake, reviewVideoUrl, reviewWindow, activeReviewNote,
    runAction, handleVisualReview, prepareVisualReview, previewSync, confirmSync,
  };
}
