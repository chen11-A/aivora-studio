import { EpisodeReviewPlaylistDrawer } from "./EpisodeReviewPlaylistDrawer";
import { EditorTransport } from "./EditorTransport";
import { useEditorTaskFocus } from "./useEditorTaskFocus";
import { captureWorkspaceReply } from "../../store/studio-session";
import { useActiveFeedback, useFeedbackAnchor } from "./ActiveFeedbackOverlay";
import { JianyingRoundtripDrawer } from "../../components/JianyingRoundtripPanel";
import { episodeSubtitleFixedDigest, isEpisodeSubtitleTrackStale } from "@shared/episode-subtitle-track";
import { cancelPlayheadRestore, pendingPlayheadRestore, savePlayhead } from "../../store/resume-playhead";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Frame, Monitor, Smartphone } from "lucide-react";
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

const EMPTY_SEAM_AUDITS: SeamContinuityAudit[] = [];
const RETURN_NAN = () => Number.NaN;

export function EditorStage() {
  const reply = captureWorkspaceReply();
  const workspace = useStudioStore((s) => s.workspace);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const storeActiveShotId = useStudioStore((s) => s.activeShotId);
  const updateProjectSettings = useStudioStore((s) => s.updateProjectSettings);
  const editShot = useStudioStore((s) => s.editShot);
  const showToast = useStudioStore((s) => s.showToast);

  const [trimPulseSeq, setTrimPulseSeq] = useState(0);
  const [stepFps, setStepFps] = useState(30);
  const [timelineHeightPx, setTimelineHeightPx] = useState(236);
  const [selectedCueId, setSelectedCueId] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<EditorInspectorTab>("video");
  const [safeZoneVisible, setSafeZoneVisible] = useState(false);
  const [focusedSeamIndex, setFocusedSeamIndex] = useState<number | null>(null);
  const [continuationSeam, setContinuationSeam] = useState<{ prevShotId: string; nextShotId: string } | null>(null);
  const [selectedInspectorShotId, setSelectedInspectorShotId] = useState<string | null>(null);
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
  useEditorTaskFocus({ workspace, effectiveEpId, playback, synced: previewPlan.synced, inspectorTab, setInspectorTab,
    selectedInspectorShotId, setSelectedInspectorShotId, initialFocusSyncedEpRef, restoringShotRef });

  useEffect(() => {
    if (!reply.active() || !previewPlan.synced || playback.segments.length === 0) return;
    if (initialFocusSyncedEpRef.current === effectiveEpId) return;
    initialFocusSyncedEpRef.current = effectiveEpId;
    if (!storeActiveShotId) return;
    const pending = workspace && pendingPlayheadRestore(workspace.project.id, effectiveEpId, storeActiveShotId);
    const idx = playback.segments.findIndex((seg) => seg.shot.id === (pending?.shotId ?? storeActiveShotId));
    if (pending?.inspectorShotId) setSelectedInspectorShotId(pending.inspectorShotId);
    if (pending && idx >= 0) {
      const segment = playback.segments[idx]!;
      restoringShotRef.current = segment.shot.id;
      cancelPlayheadRestore();
      playback.seekToShot(idx, pending.offset, "instant");
    } else if (pending) {
      cancelPlayheadRestore();
      showToast("上次游标所在镜头无法预览，未恢复游标。");
    } else if (idx > 0) {
      restoringShotRef.current = playback.segments[idx]!.shot.id;
      playback.seekToShot(idx);
    }
  }, [previewPlan.timeline, playback, effectiveEpId, storeActiveShotId]);

  const lastSavedPlayheadRef = useRef<{ shotId: string; savedAt: number }>({ shotId: "", savedAt: 0 });
  useEffect(() => {
    if (!reply.active() || !workspace || !previewPlan.synced || !playback.activeSegment || restoringShotRef.current || initialFocusSyncedEpRef.current !== effectiveEpId) return;
    const shotId = playback.activeSegment.shot.id;
    const now = performance.now();
    if (playback.playing && lastSavedPlayheadRef.current.shotId === shotId && now - lastSavedPlayheadRef.current.savedAt < 1000) return;
    lastSavedPlayheadRef.current = { shotId, savedAt: now };
    savePlayhead(workspace.project.id, effectiveEpId, shotId, playback.offsetInShotSec, selectedInspectorShotId ?? undefined);
  }, [workspace, effectiveEpId, previewPlan.synced, selectedInspectorShotId, playback.activeSegment, playback.offsetInShotSec, playback.playing]);

  const activeStage = useStudioStore((s) => s.activeStage);
  useEffect(() => {
    if (!reply.active() || activeStage !== "editor" || initialFocusSyncedEpRef.current !== effectiveEpId) return;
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
  const takeById = useMemo(
    () => (workspace ? new Map(workspace.takes.map((t) => [t.id, t])) : new Map<string, (typeof workspace extends null ? never : NonNullable<typeof workspace>["takes"][number])>()),
    [workspace],
  );
  const currentTake = playheadShot && playback.activeSegment?.visualTakeId
    ? (takeById.get(playback.activeSegment.visualTakeId) ?? null)
    : null;
  const currentSpeech =
    currentShot?.selectedSpeechTakeId
      ? (takeById.get(currentShot.selectedSpeechTakeId) ?? null)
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
      if (res.ok && res.workspace && reply.active() && res.workspace.project.id === workspace.project.id) {
        useEditHistoryStore.getState().recordEpisodeSubtitleCues({
          projectId: workspace.project.id, episodeId: activeEpisode.id, before: cues, after: cues,
          beforeCutDigest: activeEpisode.subtitleCutDigest ?? null, afterCutDigest: episodeSubtitleFixedDigest(workspace, activeEpisode.id), label: "固定整集字幕时钟",
        });
        if (!reply.apply(res.workspace)) return;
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
  const { lastActionSfx, timingError } = useSoundscapePreviewAudio({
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

  function clearSelection() {
    initialFocusSyncedEpRef.current = effectiveEpId;
    cancelPlayheadRestore();
    restoringShotRef.current = null;
    setSelectedInspectorShotId(null);
  }
  const actions = useEditorActions({
    workspace,
    effectiveEpId,
    activeEpisode,
    epShots,
    segments: playback.segments,
    currentShot,
    playheadShotId: playheadShot?.id ?? null,
    timelineSynced: previewPlan.synced,
    inFreezeTail: playback.inFreezeTail,
    currentTrim,
    sourceVideoTimeSec: playback.sourceVideoTimeSec,
    offsetInShotSec: playback.offsetInShotSec,
    totalSec: playback.totalSec,
    togglePlay: playback.togglePlay,
    shuttleForward: playback.shuttleForward,
    shuttleReverse: playback.shuttleReverse,
    shuttleStop: playback.shuttleStop,
    stepFrames: frame => { clearSelection(); playback.stepFrames(frame, stepFps); },
    stepBySec: playback.stepBySec,
    seekToTime: (sec, motion) => { clearSelection(); playback.seekToTime(sec, motion); },
    seekToShot: (idx) => { clearSelection(); playback.seekToShot(idx); },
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

  const [playlist, setPlaylist] = useState(false);
  const [feedback, setFeedback] = useState<{ shotId: string; episodeId: string; projectId: string; offsetSec: number } | null>(null);
  const openFeedback = () => {
    if (!workspace || !currentShot || !previewPlan.synced) return;
    const seg = playback.segments.find(s => s.shot.id === currentShot.id);
    if (!seg) return;
    if (playback.playing) playback.togglePlay();
    const atCursor = playheadShot?.id === currentShot.id;
    setFeedback({ shotId: currentShot.id, episodeId: currentShot.episodeId, projectId: workspace.project.id,
      offsetSec: atCursor ? Math.max(0, playback.playheadSec - seg.startSec) : 0 });
  };
  const syncedTimeline = previewPlan.synced ? previewPlan.timeline : null;
  const feedbackAnchor = useFeedbackAnchor(feedback, syncedTimeline);
  const review = useActiveFeedback({
    workspace, episodeId: effectiveEpId, timeline: syncedTimeline, playback, clearSelection,
    inspectorShotId: currentShot?.id, active: activeStage === "editor" && !feedbackAnchor,
  });
  const timelineActionRef = useRef({ clearSelection, seekToTime: playback.seekToTime, pause: playback.pause, setSrtRippleEnabled: actions.setSrtRippleEnabled });
  timelineActionRef.current = { clearSelection, seekToTime: playback.seekToTime, pause: playback.pause, setSrtRippleEnabled: actions.setSrtRippleEnabled };
  const handleToggleSrtRipple = useCallback(() => timelineActionRef.current.setSrtRippleEnabled((v) => !v), []);
  const handleResizeTimelineHeight = useCallback((dy: number) => setTimelineHeightPx((h) => Math.max(196, Math.min(360, h + dy))), []);
  const handleSelectClipShot = useCallback((shotId: string) => { timelineActionRef.current.clearSelection(); setSelectedInspectorShotId(shotId); }, []);
  const handleTimelineSeek = useCallback((sec: number, motion?: "glide" | "instant") => { timelineActionRef.current.clearSelection(); timelineActionRef.current.seekToTime(sec, motion); }, []);
  const handleScrubStart = useCallback(() => timelineActionRef.current.pause(), []);

  if (!workspace || !readiness) return null;
  const isPortrait = workspace.project.aspectRatio === "9:16";
  const foundIdx = currentShot ? epShots.findIndex((s) => s.id === currentShot.id) : -1;
  const highlightedIndex: number | null =
    foundIdx >= 0 ? foundIdx : (playback.activeSegment?.index ?? null);

  return (
    <div
      className="h-full grid min-h-0 overflow-y-auto"
      data-stage-keys="editor"
      style={{ gridTemplateRows: `minmax(110px, 1fr) min(${timelineHeightPx}px, max(178px, calc(100% - 110px)))` }}
    >
      {playlist && <EpisodeReviewPlaylistDrawer key={review.scope} open onClose={() => setPlaylist(false)} workspace={workspace} episodeId={effectiveEpId} shots={epShots} segments={playback.segments} seamAudits={seamAuditSummary?.seams ?? EMPTY_SEAM_AUDITS}
        frameIssue={review.frameIssue} onSeekTime={review.seek} onPlaySeam={handlePlaySeam} />}
      {feedback && feedback.projectId === workspace.project.id && feedback.episodeId === effectiveEpId &&
        <JianyingRoundtripDrawer open onClose={() => setFeedback(null)} projectId={feedback.projectId}
          episodeId={feedback.episodeId} activeShotId={feedback.shotId} anchor={feedbackAnchor} shots={epShots} />}
      <div className="aivora-editor-top min-h-0 overflow-hidden">
        <EditorClipsBin items={clipBinItems} activeIndex={highlightedIndex} onSelectShot={actions.onSelectShot} />

        <section className="bg-[var(--bg-canvas)] flex flex-col min-h-0 overflow-hidden">
          <div className="min-h-10 py-1 px-2 sm:px-4 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] flex flex-wrap items-center justify-between shrink-0 gap-x-2 gap-y-1">
            <span className="text-[12px] text-[var(--text-secondary)] truncate">
              {playheadShot && currentTake ? `正在预览：${playheadShot.title}（版本 ${currentTake.versionNumber}）` : "成片时间轴预览"}
            </span>
            {selectedInspectorShotId && currentShot?.id === selectedInspectorShotId && (
              <button className="btn-secondary truncate" type="button" onClick={clearSelection} title="取消固定，编辑播放头所在镜头">编辑固定于 {currentShot.title} · 跟随播放头</button>
            )}
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
              <button type="button" data-testid="editor-review-playlist" className="btn-secondary" onClick={() => setPlaylist(true)}>审片清单</button>
              <button type="button" className="btn-secondary" data-testid="editor-shot-feedback" accessKey="j" title="选镜反馈（Windows Alt+J）"
                disabled={!currentShot || !previewPlan.synced} onClick={openFeedback}>选镜反馈</button>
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
                ? "整集 SRT 按旧时间轴对齐，已暂停使用。当前预览按镜字幕；可重新导入匹配当前成片的 SRT。"
                : "旧整集 SRT 未记录对应剪辑版本，仍按原时间正常使用。建议先核对或重新导入。"}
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
          <div className="flex-1 min-h-0 p-2 sm:p-4 flex items-center justify-center overflow-hidden [container-type:size]">
            <InteractiveReframeStage
              shot={playheadShot}
              onUpdateReframe={(shotId, reframe) => editShot({ shotId, reframe })}
              className={`relative rounded-xl overflow-hidden bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-2xl flex items-center justify-center ${
                isPortrait ? "h-full max-h-[340px] aspect-[9/16]" : "w-full max-w-[min(600px,177.7778cqh)] aspect-video"
              }`}
            >
              <TimelinePreviewFrame workspace={workspace} playback={playback} safeZoneVisible={safeZoneVisible} lastTriggeredSfx={lastTriggeredSfx}
                fallback={(
                  <div className="text-[12px] text-[var(--text-muted)]">
                    {playback.activeSegment?.visualIssue ? `${playheadShot?.title}：${playback.activeSegment.visualIssue.message}` : previewPlan.error ?? (previewPlan.timeline ? "当前镜头暂无画面" : "正在同步成片时间轴…")}
                    {previewPlan.error && <button type="button" className="ml-2 underline" onClick={previewPlan.retry}>重试预览</button>}
                  </div>
                )}
              />
              {timingError && <p role="alert" className="absolute top-0 z-10 bg-black/80 text-amber-300">{timingError}</p>}
              <ShotOverlayPreview card={playheadShot?.overlayCard} offsetInShotSec={playback.offsetInShotSec} lastActionSfx={lastActionSfx} />
              {review.overlay}
              <EditorSubtitlePreviewBar text="" episodeCues={previewPlan.timeline?.cues} playheadSec={playback.playheadSec} style={workspace.project.subtitleStyle} aspectRatio={workspace.project.aspectRatio} offsetInShotSec={playback.offsetInShotSec} shotDurationSec={playback.activeSegment?.durationSec ?? 0} />
            </InteractiveReframeStage>
          </div>

          {activeBgmSrc && <audio ref={bgmRef} src={activeBgmSrc} loop />}

          <EditorTransport playback={playback} actions={actions} synced={previewPlan.synced} hasShot={Boolean(currentShot)}
            stepFps={stepFps} onStepFps={setStepFps} onStep={frame => { clearSelection(); playback.stepFrames(frame, stepFps); }} />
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
          activeSegmentStartSec={currentShot === playheadShot ? playback.activeSegment?.startSec ?? 0 :
            playback.segments.find((seg) => seg.shot.id === currentShot?.id)?.startSec ?? 0}
          getOffsetInShotSec={currentShot?.id === playheadShot?.id ? actions.getOffsetInShotSec : RETURN_NAN}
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

      <EditorTimeline stepFps={stepFps}
        projectId={workspace.project.id} shots={epShots} takes={workspace.takes} segments={playback.segments}
        activeIndex={highlightedIndex} playheadSec={playback.playheadSec}
        totalSec={playback.totalSec} playing={playback.playing} shuttleSpeed={playback.shuttleSpeed} clockBus={playback.clockBus} seekMotion={playback.seekMotion}
        bgmAsset={bgmAsset} bgmVolumeDb={workspace.project.bgmVolumeDb}
        bgmCues={effectiveBgmCues} episodeSubtitleCues={staleEpisodeSrt ? undefined : activeEpisode?.subtitleCues} musicAssets={musicAssets} selectedCueId={selectedCueId}
        srtRippleEnabled={actions.srtRippleEnabled}
        onToggleSrtRipple={handleToggleSrtRipple}
        onResizeHeightDelta={handleResizeTimelineHeight}
        heightPx={timelineHeightPx}
        onSelectBgmCue={handleSelectBgmCue}
        onSelectClipShot={handleSelectClipShot}
        onSeekTime={handleTimelineSeek}
        onScrubStart={handleScrubStart}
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
          onWorkspaceUpdated={(ws, toastMsg) => { if (!reply.apply(ws)) return; showToast(toastMsg); }}
        />
      )}
    </div>
  );
}
