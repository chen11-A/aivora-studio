import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Frame, Monitor, Pause, Play, RotateCcw, Smartphone } from "lucide-react";
import { resolveEffectiveEpisodeBgmCues, resolveTimelineBgmCueSpans } from "@shared/bgm-cues";
import { evaluateEpisodeExportReadiness, isVideoMediaPath, resolveActivePreservedNativeAudio, resolvePreviewVisualTake, resolveShotTrimWindow } from "@shared/media-selection";
import { previewDipAudioGain } from "@shared/preview-timeline";
import { auditEpisodeSeamsContinuity } from "@shared/seam-continuity-audit";
import { planShotSplit } from "@shared/shot-split-math";
import { resolveEffectiveColorGrade } from "@shared/types/v24-cinematics";
import { SlidingSegmentedControl } from "../../components/ui/SlidingSegmentedControl";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useStudioStore } from "../../store/useStudioStore";
import { EditorClipsBin, type EditorClipBinItem } from "./EditorClipsBin";
import { EditorInspectorPanel, type EditorInspectorTab } from "./EditorInspectorPanel";
import { EditorLivePreviewOverlay } from "./EditorLivePreviewOverlay";
import { computeLiveCinematicPreview, EditorSafeZoneOverlay } from "./EditorSafeZoneOverlay";
import { EditorTimeline } from "./EditorTimeline";
import { SeamContinuationModal } from "./SeamContinuationModal";
import { EditorSubtitlePreviewBar, ShotOverlayPreview } from "./ShotOverlayPreview";
import { computeLiveTransitionState } from "./timeline-math";
import { useBgmPreviewSync } from "./useBgmPreviewSync";
import { useSeamPreviewAudio } from "./useSeamPreviewAudio";
import { useSoundscapePreviewAudio } from "./useSoundscapePreviewAudio";
import { TimelinePreviewMedia, TimelinePreviewPreservedAudio, TimelinePreviewSpeech } from "./TimelinePreviewMedia";
import { useFinalizedPreviewTimeline } from "./useFinalizedPreviewTimeline";
import { useTimelinePlayback } from "./useTimelinePlayback";

function fmtTime(sec: number): string {
  const totalTenths = Math.max(0, Math.round(sec * 10));
  const m = Math.floor(totalTenths / 600);
  const s = Math.floor((totalTenths % 600) / 10);
  const tenth = totalTenths % 10;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${tenth}`;
}

export function EditorStage() {
  const workspace = useStudioStore((s) => s.workspace);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const updateProjectSettings = useStudioStore((s) => s.updateProjectSettings);
  const editShot = useStudioStore((s) => s.editShot);
  const showToast = useStudioStore((s) => s.showToast);

  const [trimPulseSeq, setTrimPulseSeq] = useState(0);
  const [selectedCueId, setSelectedCueId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<EditorInspectorTab>("video");
  const [safeZoneVisible, setSafeZoneVisible] = useState(false);
  const [focusedSeamIndex, setFocusedSeamIndex] = useState<number | null>(null);
  const [continuationSeam, setContinuationSeam] = useState<{ prevShotId: string; nextShotId: string } | null>(null);
  const bgmRef = useRef<HTMLAudioElement | null>(null);

  const handleSelectBgmCue = useCallback((cueId: string | null) => {
    setSelectedCueId(cueId);
    if (cueId) setInspectorTab("audio");
  }, []);

  const effectiveEpId = activeEpisodeId ?? workspace?.episodes[0]?.id ?? "";
  useEffect(() => {
    setFocusedSeamIndex(null);
  }, [effectiveEpId]);

  const epShots = useMemo(
    () => (workspace ? workspace.shots.filter((s) => s.episodeId === effectiveEpId).sort((a, b) => a.orderIndex - b.orderIndex) : []),
    [workspace, effectiveEpId],
  );
  const seamAuditSummary = useMemo(
    () => (workspace && effectiveEpId ? auditEpisodeSeamsContinuity(workspace, effectiveEpId) : null),
    [workspace, effectiveEpId],
  );
  const previewPlan = useFinalizedPreviewTimeline(workspace, effectiveEpId);
  const playback = useTimelinePlayback(epShots, previewPlan.timeline);
  const handlePlaySeam = useCallback(
    (cutTimeSec: number, seamIndex: number) => {
      setFocusedSeamIndex(seamIndex);
      playback.playSeamWindow(cutTimeSec, seamIndex, 1.0);
    },
    [playback.playSeamWindow],
  );
  const problemSegments = useMemo(() => playback.segments.filter((segment) => segment.visualIssue), [playback.segments]);
  const client = getDesktopClient();
  const resolveSrc = (mediaPath: string | null | undefined) => {
    if (!mediaPath || !workspace) return null;
    return mediaPath.startsWith("data:") ? mediaPath : client.mediaUrl(workspace.project.id, mediaPath);
  };

  const currentShot = playback.activeSegment?.shot ?? null;
  const currentTrim = currentShot ? resolveShotTrimWindow(currentShot) : null;
  const currentTake = workspace && currentShot ? workspace.takes.find((t) => t.id === playback.activeSegment?.visualTakeId) ?? null : null;
  const currentSpeech =
    workspace && currentShot
      ? workspace.takes.find((t) => t.id === playback.activeSegment?.speechTakeId) ?? null
      : null;
  const previewSrc = playback.activeSegment?.visualIssue ? null : resolveSrc(currentTake?.mediaPath);
  const previewIsVideo = isVideoMediaPath(currentTake?.mediaPath);
  const bgmAsset = workspace?.project.bgmAssetId
    ? (workspace.assets.find((a) => a.id === workspace.project.bgmAssetId) ?? null)
    : null;
  const musicAssets = useMemo(
    () => (workspace ? workspace.assets.filter((a) => a.kind === "music") : []),
    [workspace],
  );
  const activeEpisode = workspace?.episodes.find((e) => e.id === effectiveEpId);
  const episodeColorGrade = activeEpisode?.colorGradePreset ?? "none";
  const effectiveShotGrade = resolveEffectiveColorGrade(episodeColorGrade, currentShot?.colorGradePreset);
  const effectiveBgmCues = useMemo(
    () => (workspace && effectiveEpId ? resolveEffectiveEpisodeBgmCues(workspace, effectiveEpId, epShots.length) : []),
    [workspace, effectiveEpId, epShots.length],
  );
  const bgmSpans = useMemo(
    () => resolveTimelineBgmCueSpans({ cues: effectiveBgmCues, windows: playback.segments, assets: musicAssets }),
    [effectiveBgmCues, playback.segments, musicAssets],
  );
  const hasActiveDialogue = playback.segments.some((seg) =>
    playback.playheadSec >= seg.startSec && playback.playheadSec < seg.endSec && (seg.speechTakeId || seg.shot.dialogue.trim()),
  );
  const { activeBgmSrc } = useBgmPreviewSync({
    bgmRef, projectId: workspace?.project.id ?? "", spans: bgmSpans,
    playheadSec: playback.playheadSec, playing: playback.playing, hasActiveDialogue,
  });
  const { lastTriggeredSfx } = useSeamPreviewAudio({
    segments: playback.segments, playheadSec: playback.playheadSec, playing: playback.playing,
  });
  const { lastActionSfx } = useSoundscapePreviewAudio({
    segments: playback.segments, playheadSec: playback.playheadSec, playing: playback.playing,
  });
  const liveTransition = useMemo(
    () => computeLiveTransitionState(playback.segments, playback.playheadSec),
    [playback.segments, playback.playheadSec],
  );
  const liveCinematic = useMemo(
    () =>
      computeLiveCinematicPreview({
        colorGrade: effectiveShotGrade,
        reframe: currentShot?.reframe,
        impactFx: currentShot?.impactFx,
        offsetInShotSec: playback.offsetInShotSec,
        inFreezeTail: playback.inFreezeTail,
      }),
    [effectiveShotGrade, currentShot?.reframe, currentShot?.impactFx, playback.offsetInShotSec, playback.inFreezeTail],
  );
  const incomingSegment = liveTransition.type === "dissolve"
    ? playback.segments.find((seg) => seg.shot.id === liveTransition.incomingShotId) ?? null : null;
  const incomingTake = workspace?.takes.find((t) => t.id === incomingSegment?.visualTakeId);
  const incomingSrc = incomingSegment?.visualIssue ? null : resolveSrc(incomingTake?.mediaPath);
  const blend = liveTransition.type === "dissolve" ? liveTransition.blendOpacity : 0;
  const dipGainFor = (index: number) => previewDipAudioGain(playback.segments, index, playback.playheadSec);
  const speechSegments = playback.segments.filter((seg) =>
    playback.playheadSec >= seg.startSec && playback.playheadSec < seg.endSec && seg.speechTakeId,
  );
  const preservedAudioSegments = playback.segments
    .map((seg) => ({
      seg,
      pna: resolveActivePreservedNativeAudio(seg.shot, Boolean(seg.speechTakeId)),
    }))
    .filter(
      (item): item is { seg: (typeof playback.segments)[number]; pna: NonNullable<ReturnType<typeof resolveActivePreservedNativeAudio>> } =>
        Boolean(item.pna) && playback.playheadSec >= item.seg.startSec && playback.playheadSec < item.seg.endSec,
    );

  const markTrimIn = () => {
    if (!currentShot || !currentTrim) return;
    const minSpan = Math.max(0.5, Number((0.5 * currentTrim.playbackRate).toFixed(2)));
    const t = Number(Math.max(0, playback.sourceVideoTimeSec).toFixed(1));
    const nextOut = currentTrim.trimOutSec > t + minSpan ? currentTrim.trimOutSec : Number((t + Math.max(1, minSpan)).toFixed(1));
    editShot({ shotId: currentShot.id, trimInSec: t, trimOutSec: nextOut });
    setTrimPulseSeq((n) => n + 1);
  };
  const markTrimOut = () => {
    if (!currentShot || !currentTrim) return;
    const minSpan = Math.max(0.5, Number((0.5 * currentTrim.playbackRate).toFixed(2)));
    const t = Number(Math.max(currentTrim.trimInSec + minSpan, playback.sourceVideoTimeSec).toFixed(1));
    editShot({ shotId: currentShot.id, trimInSec: currentTrim.trimInSec, trimOutSec: t });
    setTrimPulseSeq((n) => n + 1);
  };

  const canSplitCurrentShot = Boolean(currentShot && planShotSplit(currentShot, playback.offsetInShotSec).ok);

  const handleSplitCurrentShot = async () => {
    if (!workspace || !currentShot) return;
    const splitOffsetSec = Number(playback.offsetInShotSec.toFixed(2));
    const res = await client.splitShotAtTime({ projectId: workspace.project.id, shotId: currentShot.id, splitOffsetSec });
    if (res.ok && res.workspace) {
      useStudioStore.setState({ workspace: res.workspace });
      if (res.firstShotId && res.secondShotId && res.snapshot) {
        useEditHistoryStore.getState().recordShotSplit({
          projectId: workspace.project.id, episodeId: currentShot.episodeId,
          firstShotId: res.firstShotId, secondShotId: res.secondShotId, splitOffsetSec, snapshot: res.snapshot,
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
    const res = await client.reorderEpisodeShots({ projectId: workspace.project.id, episodeId: effectiveEpId, orderedShotIds });
    if (res.ok && res.workspace) {
      useStudioStore.setState({ workspace: res.workspace });
      useEditHistoryStore.getState().recordShotReorder({
        projectId: workspace.project.id, episodeId: effectiveEpId, beforeOrder, afterOrder: orderedShotIds,
      });
    }
    showToast(res.message);
  };

  const handleUpdateEpisodeSubtitleCues = async (subtitleCues: NonNullable<typeof activeEpisode>["subtitleCues"], label?: string) => {
    if (!workspace || !effectiveEpId) return;
    const nextCues = subtitleCues ?? [];
    const prevCues = activeEpisode?.subtitleCues ?? [];
    useEditHistoryStore.getState().recordEpisodeSubtitleCues({ projectId: workspace.project.id, episodeId: effectiveEpId, before: prevCues, after: nextCues, label });
    useStudioStore.setState({ workspace: { ...workspace, episodes: workspace.episodes.map((e) => (e.id === effectiveEpId ? { ...e, subtitleCues: nextCues } : e)) } });
    const res = await client.setEpisodeSubtitleCues({ projectId: workspace.project.id, episodeId: effectiveEpId, subtitleCues: nextCues });
    if (res.ok && res.workspace) useStudioStore.setState({ workspace: res.workspace });
    else if (!res.ok) showToast(res.message);
  };

  const hotkeyRef = useRef({ togglePlay: playback.togglePlay, markTrimIn, markTrimOut, handleSplitCurrentShot, stepBySec: playback.stepBySec, seekToTime: playback.seekToTime, seekToShot: playback.seekToShot, totalSec: playback.totalSec });
  hotkeyRef.current = { togglePlay: playback.togglePlay, markTrimIn, markTrimOut, handleSplitCurrentShot, stepBySec: playback.stepBySec, seekToTime: playback.seekToTime, seekToShot: playback.seekToShot, totalSec: playback.totalSec };

  const handleSelectShot = useCallback((index: number) => {
    setFocusedSeamIndex(null);
    hotkeyRef.current.seekToShot(index);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"]')) return;
      if (e.target instanceof HTMLElement && ["input", "textarea", "select"].includes(e.target.tagName.toLowerCase())) return;
      if ((e.metaKey || e.ctrlKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === "z" && !e.shiftKey) { e.preventDefault(); void useEditHistoryStore.getState().undo(); }
        else if (key === "y" || (key === "z" && e.shiftKey)) { e.preventDefault(); void useEditHistoryStore.getState().redo(); }
        return;
      }
      if (e.altKey) return;
      if (e.key === " ") { e.preventDefault(); hotkeyRef.current.togglePlay(); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); hotkeyRef.current.stepBySec(e.shiftKey ? -1 : -0.1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); hotkeyRef.current.stepBySec(e.shiftKey ? 1 : 0.1); }
      else if (e.key === "Home") { e.preventDefault(); hotkeyRef.current.seekToTime(0, "instant"); }
      else if (e.key === "End") { e.preventDefault(); hotkeyRef.current.seekToTime(hotkeyRef.current.totalSec, "instant"); }
      else if (e.key === "i" || e.key === "I") { e.preventDefault(); hotkeyRef.current.markTrimIn(); }
      else if (e.key === "o" || e.key === "O") { e.preventDefault(); hotkeyRef.current.markTrimOut(); }
      else if (e.key === "s" || e.key === "S") { e.preventDefault(); void hotkeyRef.current.handleSplitCurrentShot(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const readiness = useMemo(() => {
    if (!workspace) return null;
    const base = evaluateEpisodeExportReadiness(workspace, activeEpisodeId);
    if (!problemSegments.length) return base;
    return { ...base, canExport: false, canFormalExport: false,
      visualReadyCount: Math.max(0, base.visualReadyCount - problemSegments.length),
      realVideoCount: Math.max(0, base.realVideoCount - problemSegments.length),
      blockingReason: "素材异常，请恢复原文件或在分镜中替换后再导出。",
      formalBlockingIssues: [...base.formalBlockingIssues, ...problemSegments.map((segment) => ({
        shotId: segment.shot.id, shotIndex: segment.index + 1, shotTitle: segment.shot.title,
        reason: segment.visualIssue!.message, suggestion: "恢复原文件后重试，或前往分镜导入替换视频。",
      }))],
    };
  }, [workspace, activeEpisodeId, problemSegments]);
  const clipBinItems = useMemo<EditorClipBinItem[]>(() => {
    if (!workspace) return [];
    return epShots.map((shot) => {
      const win = resolveShotTrimWindow(shot);
      const seg = playback.segments.find((segment) => segment.shot.id === shot.id);
      const effectiveDurationSec = Number((seg?.durationSec ?? win.effectiveDurationSec).toFixed(1));
      return {
        shot, versionNumber: resolvePreviewVisualTake(shot, workspace.takes)?.versionNumber ?? null,
        previewIssue: seg?.visualIssue?.message,
        isTrimmed: win.isTrimmed, trimInSec: win.trimInSec, trimOutSec: win.trimOutSec, effectiveDurationSec,
      };
    });
  }, [epShots, workspace, playback.segments]);

  if (!workspace || !readiness) return null;
  const isPortrait = workspace.project.aspectRatio === "9:16";

  return (
    <div className="h-full grid grid-rows-[minmax(0,1fr)_228px] min-h-0 overflow-hidden">
      <div className="aivora-editor-top min-h-0 overflow-hidden">
        <EditorClipsBin items={clipBinItems} activeIndex={playback.activeSegment?.index ?? null} onSelectShot={handleSelectShot} />

        <section className="bg-[var(--bg-canvas)] flex flex-col min-h-0 overflow-hidden">
          <div className="h-10 px-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-between shrink-0 gap-2">
            <span className="text-[12px] text-[var(--text-secondary)] truncate">
              {currentShot && currentTake ? `正在预览：${currentShot.title}（版本 ${currentTake.versionNumber}）` : "成片时间轴预览"}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                data-testid="btn-toggle-safe-zone"
                onClick={() => setSafeZoneVisible((v) => !v)}
                title="切换平台安全区参考线（9:16 抖音/红果避让区，16:9 动作与字幕安全框；仅预览不烧入成片）"
                className={`h-7 px-2 rounded-md border text-[11px] inline-flex items-center gap-1 cursor-pointer transition-colors ${
                  safeZoneVisible
                    ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--text-primary)] font-medium"
                    : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Frame className="w-3 h-3" />
                <span>安全区</span>
              </button>
              <SlidingSegmentedControl
                ariaLabel="成片画幅比例" size="sm" tone="surface" value={workspace.project.aspectRatio}
                onChange={(ratio) => void updateProjectSettings({ aspectRatio: ratio })}
                options={[
                  { id: "16:9", content: () => <><Monitor className="w-3 h-3" /><span className="tabular-nums">16:9</span></> },
                  { id: "9:16", content: () => <><Smartphone className="w-3 h-3" /><span className="tabular-nums">9:16</span></> },
                ]}
              />
            </div>
          </div>

          {problemSegments.length > 0 && (
            <div role="status" data-testid="preview-media-issues" className="shrink-0 max-h-24 overflow-y-auto px-4 py-2 text-[11px] text-[var(--text-secondary)]">
              {problemSegments.map((segment) => (
                <div key={segment.shot.id}>
                  <span>{segment.shot.title}：{segment.visualIssue!.message}</span>
                  <button type="button" data-testid={`preview-replace-${segment.shot.id}`} className="ml-2 underline" onClick={() => void useStudioStore.getState().jumpToShot(segment.shot.id)}>去分镜替换</button>
                </div>
              ))}
              <button type="button" data-testid="preview-issue-retry" className="underline" onClick={previewPlan.retry}>重试素材</button>
            </div>
          )}
          <div className="flex-1 min-h-0 p-4 flex items-center justify-center overflow-hidden">
            <div
              className={`relative rounded-xl overflow-hidden bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-2xl flex items-center justify-center ${
                isPortrait ? "h-full max-h-[340px] aspect-[9/16]" : "w-full max-w-[600px] aspect-video"
              }`}
            >
              {previewSrc && playback.activeSegment ? (
                <TimelinePreviewMedia key={currentTake?.id} src={previewSrc} isVideo={previewIsVideo}
                  segment={playback.activeSegment} timeSec={playback.playheadSec} playing={playback.playing}
                  volume={(currentShot?.nativeAudioEnabled === false ? 0 : (currentSpeech ? Math.pow(10, -10 / 20) : 1)) * (1 - blend) * dipGainFor(playback.activeSegment.index)}
                  style={liveCinematic.mediaStyle} alt={currentShot?.title} />
              ) : (
                <div className="text-[12px] text-[var(--text-muted)]">
                  {playback.activeSegment?.visualIssue ? `${currentShot?.title}：${playback.activeSegment.visualIssue.message}` : previewPlan.error ?? (previewPlan.timeline ? "当前镜头暂无画面" : "正在同步成片时间轴…")}
                  {previewPlan.error && <button type="button" className="ml-2 underline" onClick={previewPlan.retry}>重试预览</button>}
                </div>
              )}
              {incomingSrc && incomingSegment && (
                <div data-testid="live-transition-dissolve" className="pointer-events-none absolute inset-0 z-10" style={{ opacity: blend }}>
                  <TimelinePreviewMedia key={incomingTake?.id} src={incomingSrc} isVideo={isVideoMediaPath(incomingTake?.mediaPath)}
                    segment={incomingSegment} timeSec={playback.playheadSec} playing={playback.playing}
                    volume={(incomingSegment.shot.nativeAudioEnabled === false ? 0 : (incomingSegment.speechTakeId ? Math.pow(10, -10 / 20) : 1)) * blend * dipGainFor(incomingSegment.index)} />
                </div>
              )}
              <EditorLivePreviewOverlay transition={liveTransition} lastTriggeredSfx={lastTriggeredSfx} />
              <EditorSafeZoneOverlay visible={safeZoneVisible} aspectRatio={workspace.project.aspectRatio} flashOpacity={liveCinematic.flashOpacity} inFreezeTail={playback.inFreezeTail} />
              <ShotOverlayPreview card={currentShot?.overlayCard} offsetInShotSec={playback.offsetInShotSec} lastActionSfx={lastActionSfx} />
              <EditorSubtitlePreviewBar text="" episodeCues={previewPlan.timeline?.cues} playheadSec={playback.playheadSec} style={workspace.project.subtitleStyle} aspectRatio={workspace.project.aspectRatio} offsetInShotSec={playback.offsetInShotSec} shotDurationSec={playback.activeSegment?.durationSec ?? 0} />
            </div>
          </div>

          {speechSegments.map((seg) => {
            const take = workspace.takes.find((t) => t.id === seg.speechTakeId);
            const src = resolveSrc(take?.mediaPath);
            const volume = (seg === incomingSegment ? blend : 1 - blend) * dipGainFor(seg.index);
            return src ? <TimelinePreviewSpeech key={seg.shot.id} src={src} segment={seg} timeSec={playback.playheadSec} playing={playback.playing} volume={volume} /> : null;
          })}
          {preservedAudioSegments.map(({ seg, pna }) => {
            const src = resolveSrc(pna.mediaPath);
            const db = (seg.speechTakeId ? -10 : 0) + (pna.gainDb ?? 0);
            const volume = Math.pow(10, db / 20) * (seg === incomingSegment ? blend : 1 - blend) * dipGainFor(seg.index);
            return src ? <TimelinePreviewPreservedAudio key={`pna_${seg.shot.id}`} src={src} preserved={pna} segment={seg} timeSec={playback.playheadSec} playing={playback.playing} volume={volume} /> : null;
          })}
          {activeBgmSrc && <audio ref={bgmRef} src={activeBgmSrc} loop />}

          <div className="h-10 px-4 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-center gap-3 shrink-0">
            <button type="button" onClick={playback.resetToStart} className="aivora-pressable p-1.5 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer" title="回到片头">
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
            <button
              type="button" data-testid="editor-play-toggle" disabled={!previewPlan.synced} onClick={playback.togglePlay}
              className="aivora-pressable w-7 h-7 rounded-full bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white flex items-center justify-center cursor-pointer shadow-sm"
              title={playback.playing ? "暂停预览 (Space)" : "连续播放成片 (Space)"}
            >
              <span key={playback.playing ? "pause" : "play"} className="aivora-icon-pop inline-flex">
                {playback.playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
              </span>
            </button>
            <span className="text-[12px] font-medium text-[var(--text-primary)] tabular-nums" data-testid="editor-timecode">
              {fmtTime(playback.playheadSec)} / {fmtTime(playback.totalSec)}
            </span>
            {playback.seamWindow && (
              <span
                data-testid="active-seam-window-badge"
                className="px-2 py-0.5 rounded-full bg-[var(--accent-primary-soft)] border border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] text-[10px] font-medium tabular-nums"
              >
                看接缝 ±1s ({playback.seamWindow.startSec.toFixed(1)}s–{playback.seamWindow.endSec.toFixed(1)}s)
              </span>
            )}
            {currentShot && (
              <div className="flex items-center gap-1 pl-2 border-l border-[var(--border-subtle)]">
                <button type="button" data-testid="btn-mark-in" onClick={markTrimIn} className="aivora-pressable h-6 px-2 rounded-md bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer" title="将当前位置设为本镜入点 (快捷键 I)">
                  [ 设为入点
                </button>
                <button type="button" data-testid="btn-mark-out" onClick={markTrimOut} className="aivora-pressable h-6 px-2 rounded-md bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer" title="将当前位置设为本镜出点 (快捷键 O)">
                  设为出点 ]
                </button>
              </div>
            )}
          </div>
        </section>

        <EditorInspectorPanel
          workspace={workspace}
          effectiveEpId={effectiveEpId}
          activeEpisode={activeEpisode}
          epShotsCount={epShots.length}
          activeShotIndex={playback.activeSegment?.index ?? 0}
          currentShot={currentShot}
          currentTrim={currentTrim}
          currentSpeech={currentSpeech}
          activeSegmentStartSec={playback.activeSegment?.startSec ?? 0}
          offsetInShotSec={playback.offsetInShotSec}
          playheadSec={playback.playheadSec}
          totalSec={playback.totalSec}
          episodeColorGrade={episodeColorGrade}
          effectiveBgmCues={effectiveBgmCues}
          bgmAsset={bgmAsset}
          musicAssets={musicAssets}
          selectedCueId={selectedCueId}
          onSelectCue={setSelectedCueId}
          trimPulseSeq={trimPulseSeq}
          onBumpTrimPulse={() => setTrimPulseSeq((n) => n + 1)}
          readiness={readiness}
          activeTab={inspectorTab}
          onTabChange={setInspectorTab}
          onUpdateEpisodeSubtitleCues={(cues, label) => void handleUpdateEpisodeSubtitleCues(cues, label)}
          seamAudits={seamAuditSummary?.seams ?? []}
          focusedSeamIndex={playback.seamWindow?.seamIndex ?? focusedSeamIndex}
          segments={playback.segments}
          onPlaySeam={handlePlaySeam}
          onOpenSeamContinuation={(a) => setContinuationSeam({ prevShotId: a.prevShotId, nextShotId: a.nextShotId })}
        />
      </div>

      <EditorTimeline
        projectId={workspace.project.id} shots={epShots} takes={workspace.takes} segments={playback.segments}
        activeIndex={playback.activeSegment?.index ?? null} playheadSec={playback.playheadSec}
        totalSec={playback.totalSec} playing={playback.playing} seekMotion={playback.seekMotion}
        bgmAsset={bgmAsset} bgmVolumeDb={workspace.project.bgmVolumeDb}
        bgmCues={effectiveBgmCues} episodeSubtitleCues={activeEpisode?.subtitleCues} musicAssets={musicAssets} selectedCueId={selectedCueId}
        onSelectBgmCue={handleSelectBgmCue} onSeekTime={playback.seekToTime} onScrubStart={playback.pause}
        onTrimShot={(shotId, trimInSec, trimOutSec) => { editShot({ shotId, trimInSec, trimOutSec }); setTrimPulseSeq((n) => n + 1); }}
        onUpdateShotSubtitleCues={(shotId, dialogueCues) => editShot({ shotId, dialogueCues, subtitleAlignmentStatus: "aligned" })}
        onUpdateEpisodeSubtitleCues={(cues) => void handleUpdateEpisodeSubtitleCues(cues)}
        onReorderShots={(ids) => void handleReorderShots(ids)}
        onSplitCurrentShot={() => void handleSplitCurrentShot()}
        onDuplicateCurrentShot={() => void handleDuplicateCurrentShot()}
        canSplitCurrentShot={canSplitCurrentShot}
        seamAudits={seamAuditSummary?.seams ?? []}
        activeSeamIndex={playback.seamWindow?.seamIndex ?? focusedSeamIndex}
        onPlaySeam={handlePlaySeam}
      />
      {continuationSeam && effectiveEpId && (
        <SeamContinuationModal
          workspace={workspace} episodeId={effectiveEpId}
          prevShotId={continuationSeam.prevShotId} nextShotId={continuationSeam.nextShotId}
          onClose={() => setContinuationSeam(null)}
          onExtendPrevTrimOut={(shotId, nextOut) => { editShot({ shotId, trimOutSec: nextOut }); setTrimPulseSeq((n) => n + 1); }}
          onWorkspaceUpdated={(ws, toastMsg) => { useStudioStore.setState({ workspace: ws }); showToast(toastMsg); }}
        />
      )}
    </div>
  );
}
