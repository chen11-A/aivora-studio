import { useCallback, useEffect, useRef } from "react";
import type { resolveShotTrimWindow } from "@shared/media-selection";
import { planShotSplit } from "@shared/shot-split-math";
import type { Episode, ProjectWorkspace, Shot, ShotTimedCue } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useStudioStore } from "../../store/useStudioStore";

export function useEditorActions(params: {
  workspace: ProjectWorkspace | null;
  effectiveEpId: string;
  activeEpisode: Episode | undefined;
  epShots: Shot[];
  currentShot: Shot | null;
  currentTrim: ReturnType<typeof resolveShotTrimWindow> | null;
  sourceVideoTimeSec: number;
  offsetInShotSec: number;
  totalSec: number;
  togglePlay: () => void;
  stepBySec: (delta: number) => void;
  seekToTime: (sec: number, motion?: "glide" | "instant") => void;
  seekToShot: (index: number) => void;
  onBumpTrimPulse: () => void;
  onClearFocusedSeam: () => void;
}) {
  const {
    workspace,
    effectiveEpId,
    activeEpisode,
    epShots,
    currentShot,
    currentTrim,
    sourceVideoTimeSec,
    offsetInShotSec,
    totalSec,
    togglePlay,
    stepBySec,
    seekToTime,
    seekToShot,
    onBumpTrimPulse,
    onClearFocusedSeam,
  } = params;

  const editShot = useStudioStore((s) => s.editShot);
  const showToast = useStudioStore((s) => s.showToast);
  const client = getDesktopClient();

  const markTrimIn = () => {
    if (!currentShot || !currentTrim) return;
    const minSpan = Math.max(0.5, Number((0.5 * currentTrim.playbackRate).toFixed(2)));
    const t = Number(Math.max(0, sourceVideoTimeSec).toFixed(1));
    const nextOut =
      currentTrim.trimOutSec > t + minSpan
        ? currentTrim.trimOutSec
        : Number((t + Math.max(1, minSpan)).toFixed(1));
    editShot({ shotId: currentShot.id, trimInSec: t, trimOutSec: nextOut });
    onBumpTrimPulse();
  };

  const markTrimOut = () => {
    if (!currentShot || !currentTrim) return;
    const minSpan = Math.max(0.5, Number((0.5 * currentTrim.playbackRate).toFixed(2)));
    const t = Number(Math.max(currentTrim.trimInSec + minSpan, sourceVideoTimeSec).toFixed(1));
    editShot({ shotId: currentShot.id, trimInSec: currentTrim.trimInSec, trimOutSec: t });
    onBumpTrimPulse();
  };

  const canSplitCurrentShot = Boolean(currentShot && planShotSplit(currentShot, offsetInShotSec).ok);

  const handleSplitCurrentShot = async () => {
    if (!workspace || !currentShot) return;
    const splitOffsetSec = Number(offsetInShotSec.toFixed(2));
    const res = await client.splitShotAtTime({
      projectId: workspace.project.id,
      shotId: currentShot.id,
      splitOffsetSec,
    });
    if (res.ok && res.workspace) {
      useStudioStore.setState({ workspace: res.workspace });
      if (res.firstShotId && res.secondShotId && res.snapshot) {
        useEditHistoryStore.getState().recordShotSplit({
          projectId: workspace.project.id,
          episodeId: currentShot.episodeId,
          firstShotId: res.firstShotId,
          secondShotId: res.secondShotId,
          splitOffsetSec,
          snapshot: res.snapshot,
        });
      }
    }
    showToast(res.message);
  };

  const handleDuplicateCurrentShot = async () => {
    if (!workspace || !currentShot || !effectiveEpId) return;
    const res = await client.duplicateShot({ projectId: workspace.project.id, shotId: currentShot.id });
    if (res.ok && res.workspace) {
      useStudioStore.setState({ workspace: res.workspace });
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
      useStudioStore.setState({ workspace: res.workspace });
      useEditHistoryStore.getState().recordShotReorder({
        projectId: workspace.project.id,
        episodeId: effectiveEpId,
        beforeOrder,
        afterOrder: orderedShotIds,
      });
    }
    showToast(res.message);
  };

  const handleUpdateEpisodeSubtitleCues = async (
    subtitleCues: NonNullable<Episode["subtitleCues"]>,
    label?: string,
  ) => {
    if (!workspace || !effectiveEpId) return;
    const nextCues = subtitleCues ?? [];
    const prevCues = activeEpisode?.subtitleCues ?? [];
    useEditHistoryStore.getState().recordEpisodeSubtitleCues({
      projectId: workspace.project.id,
      episodeId: effectiveEpId,
      before: prevCues,
      after: nextCues,
      label,
    });
    useStudioStore.setState({
      workspace: {
        ...workspace,
        episodes: workspace.episodes.map((e) => (e.id === effectiveEpId ? { ...e, subtitleCues: nextCues } : e)),
      },
    });
    const res = await client.setEpisodeSubtitleCues({
      projectId: workspace.project.id,
      episodeId: effectiveEpId,
      subtitleCues: nextCues,
    });
    if (res.ok && res.workspace) useStudioStore.setState({ workspace: res.workspace });
    else if (!res.ok) showToast(res.message);
  };

  const ref = useRef({
    togglePlay,
    markTrimIn,
    markTrimOut,
    handleSplitCurrentShot,
    handleDuplicateCurrentShot,
    handleReorderShots,
    handleUpdateEpisodeSubtitleCues,
    stepBySec,
    seekToTime,
    seekToShot,
    totalSec,
    offsetInShotSec,
  });
  ref.current = {
    togglePlay,
    markTrimIn,
    markTrimOut,
    handleSplitCurrentShot,
    handleDuplicateCurrentShot,
    handleReorderShots,
    handleUpdateEpisodeSubtitleCues,
    stepBySec,
    seekToTime,
    seekToShot,
    totalSec,
    offsetInShotSec,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"]')) return;
      if (
        e.target instanceof HTMLElement &&
        ["input", "textarea", "select"].includes(e.target.tagName.toLowerCase())
      ) {
        return;
      }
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
      if (e.altKey) return;
      if (e.key === " ") {
        e.preventDefault();
        ref.current.togglePlay();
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
      editShot({ shotId, trimInSec, trimOutSec });
      onBumpTrimPulse();
    },
    [editShot, onBumpTrimPulse],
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
    getOffsetInShotSec,
    onMarkTrimIn,
    onMarkTrimOut,
    onSplitShot,
    onDuplicateShot,
    onReorderShots,
    onUpdateEpisodeCues,
    onTrimShot,
    onUpdateShotSubtitleCues,
    onSelectShot,
  };
}
