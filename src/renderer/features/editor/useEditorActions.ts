import { captureWorkspaceReply } from "../../store/studio-session";
import { useCallback, useEffect, useRef, useState } from "react";
import { rippleEpisodeSubtitleCues } from "@shared/episode-ripple-sync";
import { episodeSubtitleFixedDigest } from "@shared/episode-subtitle-track";
import type { resolveShotTrimWindow } from "@shared/media-selection";
import { planShotSplit } from "@shared/shot-split-math";
import type {
  Episode,
  ProjectWorkspace,
  Shot,
  ShotActionSfx,
  ShotTimedCue,
} from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";
import type { TimelineSegment } from "./useTimelinePlayback";

export function useEditorActions(params: {
  workspace: ProjectWorkspace | null;
  effectiveEpId: string;
  activeEpisode: Episode | undefined;
  epShots: Shot[];
  segments: TimelineSegment[];
  currentShot: Shot | null;
  playheadShotId: string | null;
  timelineSynced: boolean;
  inFreezeTail?: boolean;
  currentTrim: ReturnType<typeof resolveShotTrimWindow> | null;
  sourceVideoTimeSec: number;
  offsetInShotSec: number;
  totalSec: number;
  togglePlay: () => void;
  shuttleForward?: () => void;
  shuttleReverse?: () => void;
  shuttleStop?: () => void;
  stepFrames?: (frameDelta: number, fps?: number) => void;
  stepBySec: (delta: number) => void;
  seekToTime: (sec: number, motion?: "glide" | "instant") => void;
  seekToShot: (index: number) => void;
  onBumpTrimPulse: () => void;
  onClearFocusedSeam: () => void;
}) {
  const reply = captureWorkspaceReply();
  const {
    workspace,
    effectiveEpId,
    activeEpisode,
    epShots,
    segments,
    currentShot,
    playheadShotId, timelineSynced,
    inFreezeTail,
    currentTrim,
    sourceVideoTimeSec,
    offsetInShotSec,
    totalSec,
    togglePlay,
    shuttleForward,
    shuttleReverse,
    shuttleStop,
    stepFrames,
    stepBySec,
    seekToTime,
    seekToShot: seekSegment,
    onBumpTrimPulse,
    onClearFocusedSeam,
  } = params;

  const editShot = useStudioStore((s) => s.editShot);
  const showToast = useStudioStore((s) => s.showToast);
  const client = getDesktopClient();
  const [srtRippleEnabled, setSrtRippleEnabled] = useState(false);

  const handleUpdateEpisodeSubtitleCues = async (
    subtitleCues: NonNullable<Episode["subtitleCues"]>,
    label?: string,
    pinClock = false,
  ) => {
    if (!workspace || !effectiveEpId) return;
    const nextCues = subtitleCues ?? [];
    const prevCues = activeEpisode?.subtitleCues ?? [];
    const nextDigest = pinClock ? episodeSubtitleFixedDigest(workspace, effectiveEpId) : activeEpisode?.subtitleCutDigest;
    useEditHistoryStore.getState().recordEpisodeSubtitleCues({
      projectId: workspace.project.id,
      episodeId: effectiveEpId,
      before: prevCues,
      after: nextCues,
      beforeCutDigest: activeEpisode?.subtitleCutDigest ?? null,
      afterCutDigest: nextDigest ?? null,
      label,
    });
    useStudioStore.setState({
      workspace: {
        ...workspace,
        episodes: workspace.episodes.map((e) =>
          e.id === effectiveEpId
            ? { ...e, subtitleCues: nextCues, ...(pinClock ? { subtitleCutDigest: nextDigest } : {}) }
            : e,
        ),
      },
    });
    const res = await client.setEpisodeSubtitleCues({
      projectId: workspace.project.id,
      episodeId: effectiveEpId,
      subtitleCues: nextCues,
      ...(pinClock ? { subtitleCutDigest: nextDigest } : {}),
    });
    if (res.ok && res.workspace) { if (!reply.apply(res.workspace)) return; }
    else if (!res.ok) showToast(res.message);
  };

  const maybeApplySrtRipple = (shotId: string, nextIn: number, nextOut: number) => {
    if (!srtRippleEnabled || !activeEpisode?.subtitleCues?.length) return;
    const seg = segments.find((s) => s.shot.id === shotId);
    if (!seg) return;
    const rate = Math.max(0.5, Math.min(2, seg.playbackRate || 1));
    const oldSpan = (seg.trimOutSec - seg.trimInSec) / rate;
    const newSpan = (nextOut - nextIn) / rate;
    const deltaTimelineSec = Number((newSpan - oldSpan).toFixed(3));
    if (Math.abs(deltaTimelineSec) < 0.02) return;
    const rippled = rippleEpisodeSubtitleCues(activeEpisode.subtitleCues, seg.startSec, deltaTimelineSec);
    void handleUpdateEpisodeSubtitleCues(rippled, "涟漪联动顺延整集字幕", true);
  };

  const seekToShot = (index: number) => {
    const segmentIndex = segments.findIndex(seg => seg.shot.id === epShots[index]?.id);
    if (!timelineSynced || segmentIndex < 0) {
      showToast("时间轴尚未同步，请稍后重新选择镜头");
      return;
    }
    seekSegment(segmentIndex);
  };

  const canEditAtPlayhead = (shotId: string) => {
    if (!timelineSynced) { showToast("时间轴尚未同步，请同步后再设置裁点或拆镜"); return false; }
    if (shotId !== playheadShotId) { showToast("播放位置不在所选镜头内，请先定位该镜头"); return false; }
    return true;
  };
  const markTrimIn = () => {
    if (!currentShot || !currentTrim) return;
    if (!canEditAtPlayhead(currentShot.id)) return;
    if (inFreezeTail) { showToast("定格尾段没有新的源帧，请先定位到原片画面"); return; }
    const minSpan = Math.max(0.5, Number((0.5 * currentTrim.playbackRate).toFixed(2)));
    const t = Number(Math.max(0, sourceVideoTimeSec).toFixed(3));
    const nextOut =
      currentTrim.trimOutSec > t + minSpan
        ? currentTrim.trimOutSec
        : Number((t + Math.max(1, minSpan)).toFixed(1));
    maybeApplySrtRipple(currentShot.id, t, nextOut);
    editShot({ shotId: currentShot.id, trimInSec: t, trimOutSec: nextOut });
    onBumpTrimPulse();
  };

  const markTrimOut = () => {
    if (!currentShot || !currentTrim) return;
    if (!canEditAtPlayhead(currentShot.id)) return;
    if (inFreezeTail) { showToast("定格尾段没有新的源帧，请先定位到原片画面"); return; }
    const minSpan = Math.max(0.5, Number((0.5 * currentTrim.playbackRate).toFixed(2)));
    const t = Number(Math.max(currentTrim.trimInSec + minSpan, sourceVideoTimeSec).toFixed(3));
    maybeApplySrtRipple(currentShot.id, currentTrim.trimInSec, t);
    editShot({ shotId: currentShot.id, trimInSec: currentTrim.trimInSec, trimOutSec: t });
    onBumpTrimPulse();
  };

  const canSplitCurrentShot = Boolean(timelineSynced && currentShot && currentShot.id === playheadShotId && planShotSplit(currentShot, offsetInShotSec).ok);

  const splitting = useRef(false);
  const handleSplitCurrentShot = async () => {
    if (splitting.current || !workspace || !currentShot || !reply.active()) return;
    if (!canEditAtPlayhead(currentShot.id)) return;
    const splitOffsetSec = Number(offsetInShotSec.toFixed(3));
    splitting.current = true;
    try {
      const saved = await flushPendingSaves();
      if (!reply.active()) return;
      if (!saved) { showToast("请先重试保存，再拆镜。"); return; }
      const res = await client.splitShotAtTime({
        projectId: workspace.project.id,
        shotId: currentShot.id,
        splitOffsetSec,
      });
      if (!reply.active()) return;
      if (res.ok) {
        if (!res.workspace || res.firstShotId !== currentShot.id || !res.secondShotId ||
            !res.snapshot || res.snapshot.episodeId !== currentShot.episodeId) {
          showToast("拆镜回执不完整，请重新打开作品核对。");
          return;
        }
        if (!reply.apply(res.workspace)) return;
        useEditHistoryStore.getState().recordShotSplit({
          projectId: workspace.project.id,
          episodeId: currentShot.episodeId,
          firstShotId: res.firstShotId,
          secondShotId: res.secondShotId,
          splitOffsetSec,
          snapshot: res.snapshot,
        });
      }
      showToast(res.message);
    } catch {
      if (reply.active()) showToast("未收到拆镜确认，请重新打开作品核对后再操作。");
    } finally {
      splitting.current = false;
    }
  };

  const handleDuplicateCurrentShot = async () => {
    if (!workspace || !currentShot || !effectiveEpId) return;
    const res = await client.duplicateShot({ projectId: workspace.project.id, shotId: currentShot.id });
    if (res.ok && res.workspace) {
      if (!reply.apply(res.workspace)) return;
      if (res.newShotId) {
        useEditHistoryStore.getState().recordShotDuplicate({
          projectId: workspace.project.id,
          episodeId: effectiveEpId,
          sourceShotId: currentShot.id,
          duplicatedShotId: res.newShotId,
          label: `复制「${currentShot.title}」`,
        });
      }
    }
    showToast(res.message);
  };

  const handleReorderShots = async (orderedShotIds: string[]) => {
    if (!workspace || !effectiveEpId) return;
    const beforeOrder = epShots.map((s) => s.id);
    if (beforeOrder.join(",") === orderedShotIds.join(",")) return;
    const res = await client.reorderEpisodeShots({
      projectId: workspace.project.id,
      episodeId: effectiveEpId,
      orderedShotIds,
    });
    if (res.ok && res.workspace) {
      if (!reply.apply(res.workspace)) return;
      useEditHistoryStore.getState().recordShotReorder({
        projectId: workspace.project.id,
        episodeId: effectiveEpId,
        beforeOrder,
        afterOrder: orderedShotIds,
      });
    }
    showToast(res.message);
  };

  const ref = useRef({
    togglePlay,
    shuttleForward,
    shuttleReverse,
    shuttleStop,
    stepFrames,
    markTrimIn,
    markTrimOut,
    handleSplitCurrentShot,
    handleDuplicateCurrentShot,
    handleReorderShots,
    handleUpdateEpisodeSubtitleCues,
    maybeApplySrtRipple,
    stepBySec,
    seekToTime,
    seekToShot,
    totalSec,
    offsetInShotSec,
  });
  ref.current = {
    togglePlay,
    shuttleForward,
    shuttleReverse,
    shuttleStop,
    stepFrames,
    markTrimIn,
    markTrimOut,
    handleSplitCurrentShot,
    handleDuplicateCurrentShot,
    handleReorderShots,
    handleUpdateEpisodeSubtitleCues,
    maybeApplySrtRipple,
    stepBySec,
    seekToTime,
    seekToShot,
    totalSec,
    offsetInShotSec,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.repeat) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === "z" && !e.shiftKey) {
          e.preventDefault();
          void useEditHistoryStore.getState().undo();
        } else if (key === "y" || (key === "z" && e.shiftKey)) {
          e.preventDefault();
          void useEditHistoryStore.getState().redo();
        }
        return;
      }
      const control = e.target instanceof HTMLElement ? e.target.closest('button, a, [role="button"], [role="slider"]') : null;
      const transportKey = /^[,.，。jklios]$/i.test(e.key);
      if (control && !(transportKey && control.matches("button") && control.closest("[data-editor-transport]"))) return;
      if (e.altKey) return;
      if (e.key === " ") {
        e.preventDefault();
        ref.current.togglePlay();
      } else if (e.key === "j" || e.key === "J") {
        e.preventDefault();
        ref.current.shuttleReverse?.();
      } else if (e.key === "k" || e.key === "K") {
        e.preventDefault();
        ref.current.shuttleStop?.();
      } else if (e.key === "l" || e.key === "L") {
        e.preventDefault();
        ref.current.shuttleForward?.();
      } else if (e.key === "," || e.key === "，") {
        e.preventDefault();
        ref.current.stepFrames?.(-1, 30);
      } else if (e.key === "." || e.key === "。") {
        e.preventDefault();
        ref.current.stepFrames?.(1, 30);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        ref.current.stepBySec(e.shiftKey ? -1 : -0.1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        ref.current.stepBySec(e.shiftKey ? 1 : 0.1);
      } else if (e.key === "Home") {
        e.preventDefault();
        ref.current.seekToTime(0, "instant");
      } else if (e.key === "End") {
        e.preventDefault();
        ref.current.seekToTime(ref.current.totalSec, "instant");
      } else if (e.key === "i" || e.key === "I") {
        e.preventDefault();
        ref.current.markTrimIn();
      } else if (e.key === "o" || e.key === "O") {
        e.preventDefault();
        ref.current.markTrimOut();
      } else if (e.key === "s" || e.key === "S") {
        e.preventDefault();
        void ref.current.handleSplitCurrentShot();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const getOffsetInShotSec = useCallback(() => ref.current.offsetInShotSec, []);
  const onMarkTrimIn = useCallback(() => ref.current.markTrimIn(), []);
  const onMarkTrimOut = useCallback(() => ref.current.markTrimOut(), []);
  const onSplitShot = useCallback(() => void ref.current.handleSplitCurrentShot(), []);
  const onDuplicateShot = useCallback(() => void ref.current.handleDuplicateCurrentShot(), []);
  const onReorderShots = useCallback((ids: string[]) => void ref.current.handleReorderShots(ids), []);
  const onUpdateEpisodeCues = useCallback(
    (cues: NonNullable<Episode["subtitleCues"]>, label?: string) =>
      void ref.current.handleUpdateEpisodeSubtitleCues(cues, label),
    [],
  );
  const onTrimShot = useCallback(
    (shotId: string, trimInSec: number, trimOutSec: number) => {
      ref.current.maybeApplySrtRipple(shotId, trimInSec, trimOutSec);
      editShot({ shotId, trimInSec, trimOutSec });
      onBumpTrimPulse();
    },
    [editShot, onBumpTrimPulse],
  );
  const onRollTrimShots = useCallback(
    (
      left: { shotId: string; trimInSec: number; trimOutSec: number },
      right: { shotId: string; trimInSec: number; trimOutSec: number },
    ) => {
      editShot({ shotId: left.shotId, trimInSec: left.trimInSec, trimOutSec: left.trimOutSec });
      editShot({ shotId: right.shotId, trimInSec: right.trimInSec, trimOutSec: right.trimOutSec });
      onBumpTrimPulse();
    },
    [editShot, onBumpTrimPulse],
  );
  const onUpdateActionSfxCues = useCallback(
    (shotId: string, actionSfxCues: ShotActionSfx[]) => {
      editShot({ shotId, actionSfxCues });
    },
    [editShot],
  );
  const onUpdateShotSubtitleCues = useCallback(
    (shotId: string, dialogueCues: ShotTimedCue[]) => {
      editShot({ shotId, dialogueCues, subtitleAlignmentStatus: "aligned" });
    },
    [editShot],
  );
  const onSelectShot = useCallback(
    (index: number) => {
      onClearFocusedSeam();
      ref.current.seekToShot(index);
    },
    [onClearFocusedSeam],
  );

  return {
    canSplitCurrentShot,
    srtRippleEnabled,
    setSrtRippleEnabled,
    getOffsetInShotSec,
    onMarkTrimIn,
    onMarkTrimOut,
    onSplitShot,
    onDuplicateShot,
    onReorderShots,
    onUpdateEpisodeCues,
    onTrimShot,
    onRollTrimShots,
    onUpdateActionSfxCues,
    onUpdateShotSubtitleCues,
    onSelectShot,
  };
}
