import { episodeSubtitleFixedDigest, isEpisodeSubtitleTrackStale } from "@shared/episode-subtitle-track";
import { previewTimelineSnapshotKey } from "@shared/preview-timeline";
import { previewSegmentPosition } from "@shared/preview-timeline";
import { ShotFeedbackPanel, type FeedbackContext } from "./ShotFeedbackPanel";
import { EpisodeReviewPlaylistDrawer } from "./EpisodeReviewPlaylistDrawer";
import { ActiveFeedbackOverlay } from "./ActiveFeedbackOverlay";
import { pendingTimedVisualReviews } from "@shared/timed-visual-review";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Frame, Monitor, Pause, Play, RotateCcw, Smartphone } from "lucide-react";
import { resolveEffectiveEpisodeBgmCues, resolveTimelineBgmCueSpans } from "@shared/bgm-cues";
import { evaluateEpisodeExportReadiness, resolvePreviewVisualTake, resolveShotTrimWindow } from "@shared/media-selection";
import { auditEpisodeSeamsContinuity, type SeamContinuityAudit } from "@shared/seam-continuity-audit";
import { SlidingSegmentedControl } from "../../components/ui/SlidingSegmentedControl";
import { useStudioStore } from "../../store/useStudioStore";
import { InteractiveReframeStage } from "./DualBufferedPreviewStage";
import { EditorClipsBin, type EditorClipBinItem } from "./EditorClipsBin";
import { EditorInspectorPanel, type EditorInspectorTab } from "./EditorInspectorPanel";
import { EditorTimeline } from "./EditorTimeline";
import { SeamContinuationModal } from "./SeamContinuationModal";
import { EditorSubtitlePreviewBar, ShotOverlayPreview } from "./ShotOverlayPreview";
import { useBgmPreviewSync } from "./useBgmPreviewSync";
import { useEditorActions } from "./useEditorActions";
import { useSeamPreviewAudio } from "./useSeamPreviewAudio";
import { useSoundscapePreviewAudio } from "./useSoundscapePreviewAudio";
import { TimelinePreviewFrame } from "./TimelinePreviewFrame";
import { useFinalizedPreviewTimeline } from "./useFinalizedPreviewTimeline";
import { useTimelinePlayback } from "./useTimelinePlayback";
import { cancelPlayheadRestore, pendingPlayheadRestore, savePlayhead } from "../../store/resume-playhead";

const EMPTY_SEAM_AUDITS: SeamContinuityAudit[] = [];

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
  const storeActiveShotId = useStudioStore((s) => s.activeShotId);
  const updateProjectSettings = useStudioStore((s) => s.updateProjectSettings);
  const editShot = useStudioStore((s) => s.editShot);
  const showToast = useStudioStore((s) => s.showToast);
  const navigationTarget = useStudioStore((s) => s.navigationTarget);

  const [trimPulseSeq, setTrimPulseSeq] = useState(0);
  const [timelineHeightPx, setTimelineHeightPx] = useState(236);
  const [selectedCueId, setSelectedCueId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<EditorInspectorTab>("video");
  const [safeZoneVisible, setSafeZoneVisible] = useState(false);
  const [feedbackContext, setFeedbackContext] = useState<FeedbackContext | null>(null);
  const [reviewPlaylistOpen, setReviewPlaylistOpen] = useState(false);
  const [activeFeedbackOverlay, setActiveFeedbackOverlay] = useState<import("@shared/types/shot-feedback").ShotFeedback | null>(null);
  const [focusedSeamIndex, setFocusedSeamIndex] = useState<number | null>(null);
  const [continuationSeam, setContinuationSeam] = useState<{ prevShotId: string; nextShotId: string } | null>(null);
  const [selectedInspectorShotId, setSelectedInspectorShotId] = useState<string | null>(null);
  useEffect(() => {
    if (navigationTarget !== "episodeSubtitle") return;
    setInspectorTab("subtitle");
    const id = requestAnimationFrame(() => { document.querySelector<HTMLElement>('[data-testid="editor-inspector-tab-subtitle"]')?.focus(); useStudioStore.getState().clearNavigationTarget(); });
    return () => cancelAnimationFrame(id);
  }, [navigationTarget]);
  const bgmRef = useRef<HTMLAudioElement | null>(null);
  const initialFocusSyncedEpRef = useRef<string>("");
  const restoringShotRef = useRef<string | null>(null);

  const handleSelectBgmCue = useCallback((cueId: string | null) => {
    setSelectedCueId(cueId);
    if (cueId) setInspectorTab("audio");
  }, []);

  const effectiveEpId = activeEpisodeId ?? workspace?.episodes[0]?.id ?? "";
  useEffect(() => {
    setFocusedSeamIndex(null);
    setSelectedInspectorShotId(null);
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

  // Preserve cross-stage `activeShotId` focus when switching from StoryboardStage into EditorStage
  useEffect(() => {
    if (!previewPlan.timeline || playback.segments.length === 0) return;
    if (initialFocusSyncedEpRef.current === effectiveEpId) return;
    initialFocusSyncedEpRef.current = effectiveEpId;
    if (!storeActiveShotId) return;
    const idx = playback.segments.findIndex((seg) => seg.shot.id === storeActiveShotId);
    const pending = workspace && pendingPlayheadRestore(workspace.project.id, effectiveEpId, storeActiveShotId);
    if (pending && idx >= 0) {
      const segment = playback.segments[idx]!;
      restoringShotRef.current = segment.shot.id;
      cancelPlayheadRestore();
      playback.seekToTime(Math.min(Math.max(segment.startSec, segment.endSec - 0.001), segment.startSec + pending.offset), "instant");
    } else if (pending) {
      cancelPlayheadRestore();
      showToast("上次游标所在镜头无法预览，未恢复游标。");
    } else if (idx > 0) {
      restoringShotRef.current = playback.segments[idx]!.shot.id;
      playback.seekToShot(idx);
    }
  }, [previewPlan.timeline, playback, effectiveEpId, storeActiveShotId]);

  useEffect(() => {
    if (workspace && playback.activeSegment && !restoringShotRef.current && initialFocusSyncedEpRef.current === effectiveEpId) savePlayhead(workspace.project.id, effectiveEpId, playback.activeSegment.shot.id, playback.offsetInShotSec);
  }, [workspace, effectiveEpId, playback.activeSegment, playback.offsetInShotSec]);

  // Keep global `activeShotId` synchronized as playhead enters another shot while in Editor stage
  const activeStage = useStudioStore((s) => s.activeStage);
  useEffect(() => {
    if (activeStage !== "editor") return;
    if (restoringShotRef.current && playback.activeSegment?.shot.id !== restoringShotRef.current) return;
    restoringShotRef.current = null;
    const id = selectedInspectorShotId ?? playback.activeSegment?.shot.id ?? null;
    if (id && useStudioStore.getState().activeShotId !== id) {
      useStudioStore.setState({ activeShotId: id });
    }
  }, [activeStage, playback.activeSegment?.shot.id, selectedInspectorShotId]);

  const playSeamWindowRef = useRef(playback.playSeamWindow);
  playSeamWindowRef.current = playback.playSeamWindow;
  const handlePlaySeam = useCallback((cutTimeSec: number, seamIndex: number) => {
    setFocusedSeamIndex(seamIndex);
    playSeamWindowRef.current(cutTimeSec, seamIndex, 1.0);
  }, []);
  const problemSegments = useMemo(() => playback.segments.filter((segment) => segment.visualIssue), [playback.segments]);
  const playheadShot = playback.activeSegment?.shot ?? null;
  const currentShot = useMemo(() => {
    if (selectedInspectorShotId) {
      const found = epShots.find((s) => s.id === selectedInspectorShotId);
      if (found) return found;
    }
    return playheadShot;
  }, [selectedInspectorShotId, epShots, playheadShot]);
  const currentTrim = useMemo(() => (currentShot ? resolveShotTrimWindow(currentShot) : null), [currentShot]);
  const currentTake = workspace && playheadShot ? workspace.takes.find((t) => t.id === playback.activeSegment?.visualTakeId) ?? null : null;
  const currentSpeech =
    workspace && currentShot
      ? workspace.takes.find((t) => t.id === currentShot.selectedSpeechTakeId) ?? null
      : null;
  const bgmAsset = workspace?.project.bgmAssetId
    ? (workspace.assets.find((a) => a.id === workspace.project.bgmAssetId) ?? null)
    : null;
  const musicAssets = useMemo(
    () => (workspace ? workspace.assets.filter((a) => a.kind === "music") : []),
    [workspace],
  );
  const activeEpisode = workspace?.episodes.find((e) => e.id === effectiveEpId);
  const staleEpisodeSrt = useMemo(
    () => workspace ? isEpisodeSubtitleTrackStale(workspace, activeEpisode) : false,
    [workspace, activeEpisode],
  );
  const legacyEpisodeSrt = Boolean(activeEpisode?.subtitleCues?.length && !activeEpisode.subtitleCutDigest);
  const [savingSubtitleClock, setSavingSubtitleClock] = useState(false);
  const pinSubtitleClock = async () => {
    if (!workspace || !activeEpisode || savingSubtitleClock) return;
    const cues = activeEpisode.subtitleCues ?? [];
    setSavingSubtitleClock(true);
    try {
      const res = await getDesktopClient().setEpisodeSubtitleCues({
        projectId: workspace.project.id, episodeId: activeEpisode.id, subtitleCutDigest: episodeSubtitleFixedDigest(workspace, activeEpisode.id),
      });
      if (res.ok && res.workspace && useStudioStore.getState().workspace?.project.id === workspace.project.id) {
        useEditHistoryStore.getState().recordEpisodeSubtitleCues({
          projectId: workspace.project.id, episodeId: activeEpisode.id, before: cues, after: cues,
          beforeCutDigest: activeEpisode.subtitleCutDigest ?? null, afterCutDigest: episodeSubtitleFixedDigest(workspace, activeEpisode.id), label: "固定整集字幕时钟",
        });
        useStudioStore.setState({ workspace: res.workspace });
      }
      showToast(res.message);
    } finally {
      setSavingSubtitleClock(false);
    }
  };
  const episodeColorGrade = activeEpisode?.colorGradePreset ?? "none";
  const effectiveBgmCues = useMemo(
    () => (workspace && effectiveEpId ? resolveEffectiveEpisodeBgmCues(workspace, effectiveEpId, epShots.length) : []),
    [workspace, effectiveEpId, epShots.length],
  );
  const bgmSpans = useMemo(
    () => resolveTimelineBgmCueSpans({ cues: effectiveBgmCues, windows: playback.segments, assets: musicAssets }),
    [effectiveBgmCues, playback.segments, musicAssets],
  );
  const dialogueIntervals = previewPlan.timeline?.dialogueIntervals;
  const hasActiveDialogue = dialogueIntervals
    ? dialogueIntervals.some((span) => playback.playheadSec >= span.start && playback.playheadSec < span.end)
    : playback.segments.some((seg) =>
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
    segments: playback.segments,
    playheadSec: playback.playheadSec,
    playing: playback.playing,
    ambiencePreset: activeEpisode?.ambiencePreset,
    ambienceVolumeDb: activeEpisode?.ambienceVolumeDb,
  });
  const handleBumpTrimPulse = useCallback(() => setTrimPulseSeq((n) => n + 1), []);
  const handleClearFocusedSeam = useCallback(() => setFocusedSeamIndex(null), []);
  const handleOpenSeamContinuation = useCallback((a: SeamContinuityAudit) => {
    setContinuationSeam({ prevShotId: a.prevShotId, nextShotId: a.nextShotId });
  }, []);

  const actions = useEditorActions({
    workspace,
    effectiveEpId,
    activeEpisode,
    epShots,
    segments: playback.segments,
    currentShot,
    playheadShotId: playheadShot?.id ?? null,
    inFreezeTail: playback.inFreezeTail,
    currentTrim,
    sourceVideoTimeSec: playback.sourceVideoTimeSec,
    offsetInShotSec: playback.offsetInShotSec,
    totalSec: playback.totalSec,
    togglePlay: playback.togglePlay,
    shuttleForward: playback.shuttleForward,
    shuttleReverse: playback.shuttleReverse,
    shuttleStop: playback.shuttleStop,
    stepFrames: playback.stepFrames,
    stepBySec: playback.stepBySec,
    seekToTime: (sec, motion) => {
      setSelectedInspectorShotId(null);
      playback.seekToTime(sec, motion);
    },
    seekToShot: (idx) => {
      setSelectedInspectorShotId(null);
      playback.seekToShot(idx);
    },
    onBumpTrimPulse: handleBumpTrimPulse,
    onClearFocusedSeam: handleClearFocusedSeam,
  });

  const activeEpisodeCueIdx = useMemo(() => {
    if (inspectorTab !== "subtitle" || staleEpisodeSrt) return -1;
    const valid = (activeEpisode?.subtitleCues ?? []).filter((c) => c.text.trim().length > 0 && c.endSec > c.startSec + 0.02);
    if (!valid.length) return -1;
    return valid.findIndex((c) => playback.playheadSec >= c.startSec && playback.playheadSec <= c.endSec);
  }, [inspectorTab, staleEpisodeSrt, activeEpisode?.subtitleCues, playback.playheadSec]);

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
  const foundIdx = currentShot ? epShots.findIndex((s) => s.id === currentShot.id) : -1;
  const highlightedIndex: number | null =
    foundIdx >= 0 ? foundIdx : (playback.activeSegment?.index ?? null);

  return (
    <div
      className="h-full grid min-h-0 overflow-hidden"
      style={{ gridTemplateRows: `minmax(0, 1fr) ${timelineHeightPx}px` }}
    >
      <ShotFeedbackPanel context={feedbackContext} onClose={() => setFeedbackContext(null)} />
      <EpisodeReviewPlaylistDrawer open={reviewPlaylistOpen} onClose={() => setReviewPlaylistOpen(false)} workspace={workspace} episodeId={effectiveEpId} shots={epShots} segments={playback.segments} seamAudits={seamAuditSummary?.seams ?? EMPTY_SEAM_AUDITS} onSeekTime={(sec, fb) => { setSelectedInspectorShotId(null); setActiveFeedbackOverlay(fb ?? null); playback.seekToTime(sec, "instant"); }} onPlaySeam={handlePlaySeam} />
      <div className="aivora-editor-top min-h-0 overflow-hidden">
        <EditorClipsBin items={clipBinItems} activeIndex={highlightedIndex} onSelectShot={actions.onSelectShot} />

        <section className="bg-[var(--bg-canvas)] flex flex-col min-h-0 overflow-hidden">
          <div className="h-10 px-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-between shrink-0 gap-2">
            <span className="text-[12px] text-[var(--text-secondary)] truncate">
              {playheadShot && currentTake ? `正在预览：${playheadShot.title}（版本 ${currentTake.versionNumber}）` : "成片时间轴预览"}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button type="button" data-testid="editor-review-playlist" className="btn-secondary h-7 px-2 text-[11px]" onClick={() => setReviewPlaylistOpen(true)}>审片清单</button>
              <button type="button" data-testid="editor-shot-feedback" className="btn-secondary h-7 px-2 text-[11px]" disabled={!playback.activeSegment || !previewPlan.synced} onClick={() => {
                const segment = playback.activeSegment;
                if (!segment) return;
                if (playback.playing) playback.togglePlay();
                setFeedbackContext({ projectId: workspace.project.id, shotId: segment.shot.id, shotTitle: segment.shot.title,
                  episodeTimeSec: playback.playheadSec, sourceTimeSec: segment.visualTakeId ? previewSegmentPosition(segment, playback.playheadSec).sourceVideoTimeSec : null,
                  expectedTakeId: segment.visualTakeId, expectedEpisodeDigest: previewTimelineSnapshotKey(workspace, effectiveEpId) });
              }}>记录镜头意见</button>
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

          {(staleEpisodeSrt || legacyEpisodeSrt) && (
            <div role="status" data-testid={staleEpisodeSrt ? "episode-srt-stale" : "episode-srt-legacy"} className="shrink-0 px-4 py-2 text-[11px] bg-[var(--accent-amber-soft)]">
              {staleEpisodeSrt
                ? "整集字幕与当前画面或剪辑版本不匹配，已暂停；核对后可保留原字幕时间。"
                : "旧整集 SRT 未记录对应画面版本，已暂停；核对后可保留原字幕时间。"}
              <button type="button" disabled={savingSubtitleClock} className="ml-2 underline"
                onClick={() => void pinSubtitleClock()}>
                保留原字幕时间（固定整集时钟）
              </button>
            </div>
          )}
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
          {pendingTimedVisualReviews(workspace, effectiveEpId).length > 0 && <div role="status" className="px-4 py-2 text-xs text-amber-600">视频版本相关时码待逐项核对；预览中的旧音效和包装仅供定位，尚不能用于导出。请在镜头检查器逐项确认。</div>}
          <div className="flex-1 min-h-0 p-4 flex items-center justify-center overflow-hidden" style={{ containerType: "size" }}>
            <InteractiveReframeStage
              shot={playheadShot}
              onUpdateReframe={(shotId, reframe) => editShot({ shotId, reframe })}
              className="relative rounded-xl overflow-hidden bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-2xl flex items-center justify-center"
              style={{ width: isPortrait ? "min(100%, 191.25px, calc(100cqh * 0.5625))" : "min(100%, 600px, calc(100cqh * 1.7777778))", aspectRatio: isPortrait ? "9 / 16" : "16 / 9" }}
            >
              <TimelinePreviewFrame workspace={workspace} playback={playback} safeZoneVisible={safeZoneVisible} lastTriggeredSfx={lastTriggeredSfx}
                fallback={(
                  <div className="text-[12px] text-[var(--text-muted)]">
                    {playback.activeSegment?.visualIssue ? `${playheadShot?.title}：${playback.activeSegment.visualIssue.message}` : previewPlan.error ?? (previewPlan.timeline ? "当前镜头暂无画面" : "正在同步成片时间轴…")}
                    {previewPlan.error && <button type="button" className="ml-2 underline" onClick={previewPlan.retry}>重试预览</button>}
                  </div>
                )}
              />
              <ShotOverlayPreview card={playheadShot?.overlayCard} offsetInShotSec={playback.offsetInShotSec} lastActionSfx={lastActionSfx} />
              <ActiveFeedbackOverlay feedback={activeFeedbackOverlay} activeShotId={playheadShot?.id ?? null} onDismiss={() => setActiveFeedbackOverlay(null)} />
              <EditorSubtitlePreviewBar text="" episodeCues={previewPlan.timeline?.cues} playheadSec={playback.playheadSec} style={workspace.project.subtitleStyle} aspectRatio={workspace.project.aspectRatio} offsetInShotSec={playback.offsetInShotSec} shotDurationSec={playback.activeSegment?.durationSec ?? 0} />
            </InteractiveReframeStage>
          </div>

          {activeBgmSrc && <audio ref={bgmRef} src={activeBgmSrc} loop />}

          <div className="h-10 px-2 sm:px-4 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-center gap-1.5 sm:gap-3 shrink-0">
            <button type="button" onClick={playback.resetToStart} className="aivora-pressable p-1 sm:p-1.5 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer shrink-0" title="回到片头">
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
            <button
              type="button" data-testid="editor-play-toggle" disabled={!previewPlan.synced} onClick={playback.togglePlay}
              className="aivora-pressable w-7 h-7 rounded-full bg-[var(--accent-primary)] hover:bg-[var(--accent-primary-hover)] text-white flex items-center justify-center cursor-pointer shadow-sm shrink-0"
              title={playback.playing ? "暂停预览 (Space / K)" : "连续播放成片 (Space / JKL 穿梭)"}
            >
              <span key={playback.playing ? "pause" : "play"} className="aivora-icon-pop inline-flex">
                {playback.playing ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 ml-0.5" />}
              </span>
            </button>
            <span className="text-[11px] sm:text-[12px] font-medium text-[var(--text-primary)] tabular-nums whitespace-nowrap shrink-0" data-testid="editor-timecode">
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
              <div className="hidden sm:flex items-center gap-1 pl-2 border-l border-[var(--border-subtle)] shrink-0">
                <button type="button" data-testid="btn-mark-in" onClick={actions.onMarkTrimIn} className="aivora-pressable h-7 px-2 rounded-md bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer whitespace-nowrap" title="将当前位置设为本镜入点 (快捷键 I)">
                  [ 设为入点
                </button>
                <button type="button" data-testid="btn-mark-out" onClick={actions.onMarkTrimOut} className="aivora-pressable h-7 px-2 rounded-md bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer whitespace-nowrap" title="将当前位置设为本镜出点 (快捷键 O)">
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
          activeShotIndex={highlightedIndex ?? 0}
          currentShot={currentShot}
          currentTrim={currentTrim}
          currentSpeech={currentSpeech}
          activeSegmentStartSec={playback.activeSegment?.startSec ?? 0}
          getOffsetInShotSec={actions.getOffsetInShotSec}
          activeEpisodeCueIdx={activeEpisodeCueIdx}
          totalSec={playback.totalSec}
          episodeColorGrade={episodeColorGrade}
          effectiveBgmCues={effectiveBgmCues}
          bgmAsset={bgmAsset}
          musicAssets={musicAssets}
          selectedCueId={selectedCueId}
          onSelectCue={setSelectedCueId}
          trimPulseSeq={trimPulseSeq}
          onBumpTrimPulse={handleBumpTrimPulse}
          readiness={readiness}
          activeTab={inspectorTab}
          onTabChange={setInspectorTab}
          onUpdateEpisodeSubtitleCues={actions.onUpdateEpisodeCues}
          seamAudits={seamAuditSummary?.seams ?? EMPTY_SEAM_AUDITS}
          focusedSeamIndex={playback.seamWindow?.seamIndex ?? focusedSeamIndex}
          segments={playback.segments}
          onPlaySeam={handlePlaySeam}
          onOpenSeamContinuation={handleOpenSeamContinuation}
        />
      </div>

      <EditorTimeline
        projectId={workspace.project.id} shots={epShots} takes={workspace.takes} segments={playback.segments}
        activeIndex={highlightedIndex} playheadSec={playback.playheadSec}
        totalSec={playback.totalSec} playing={playback.playing} shuttleSpeed={playback.shuttleSpeed} clockBus={playback.clockBus} seekMotion={playback.seekMotion}
        bgmAsset={bgmAsset} bgmVolumeDb={workspace.project.bgmVolumeDb}
        bgmCues={effectiveBgmCues} episodeSubtitleCues={staleEpisodeSrt ? undefined : activeEpisode?.subtitleCues} musicAssets={musicAssets} selectedCueId={selectedCueId}
        srtRippleEnabled={actions.srtRippleEnabled}
        onToggleSrtRipple={() => actions.setSrtRippleEnabled((v) => !v)}
        onResizeHeightDelta={(dy) => setTimelineHeightPx((h) => Math.max(196, Math.min(360, h + dy)))}
        heightPx={timelineHeightPx}
        onSelectBgmCue={handleSelectBgmCue}
        onSelectClipShot={(shotId) => { cancelPlayheadRestore(); restoringShotRef.current = null; setSelectedInspectorShotId(shotId); }}
        onSeekTime={(sec, motion) => { cancelPlayheadRestore(); restoringShotRef.current = null; setSelectedInspectorShotId(null); playback.seekToTime(sec, motion); }}
        onScrubStart={playback.pause}
        onTrimShot={actions.onTrimShot}
        onRollTrimShots={actions.onRollTrimShots}
        onUpdateActionSfxCues={actions.onUpdateActionSfxCues}
        onUpdateShotSubtitleCues={actions.onUpdateShotSubtitleCues}
        onUpdateEpisodeSubtitleCues={actions.onUpdateEpisodeCues}
        onReorderShots={actions.onReorderShots}
        onSplitCurrentShot={actions.onSplitShot}
        onDuplicateCurrentShot={actions.onDuplicateShot}
        canSplitCurrentShot={actions.canSplitCurrentShot}
        seamAudits={seamAuditSummary?.seams ?? EMPTY_SEAM_AUDITS}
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
