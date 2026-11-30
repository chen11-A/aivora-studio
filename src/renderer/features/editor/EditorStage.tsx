import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Download, Frame, Monitor, Pause, Play, RotateCcw, Scissors, Smartphone } from "lucide-react";
import { resolveEffectiveEpisodeBgmCues, resolveTimelineBgmCueSpans } from "@shared/bgm-cues";
import { evaluateEpisodeExportReadiness, isVideoMediaPath, resolveEffectiveSpeechTake, resolvePreviewVisualTake, resolveShotTrimWindow } from "@shared/media-selection";
import { planShotSplit } from "@shared/shot-split-math";
import { resolveEffectiveColorGrade } from "@shared/types/v24-cinematics";
import { SlidingSegmentedControl } from "../../components/ui/SlidingSegmentedControl";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useStudioStore } from "../../store/useStudioStore";
import { BgmTrackControls } from "./BgmTrackControls";
import { EditorClipsBin, type EditorClipBinItem } from "./EditorClipsBin";
import { EditorLivePreviewOverlay } from "./EditorLivePreviewOverlay";
import { computeLiveCinematicPreview, EditorSafeZoneOverlay } from "./EditorSafeZoneOverlay";
import { EditorTimeline } from "./EditorTimeline";
import { ShotCinematicControls } from "./ShotCinematicControls";
import { ShotOverlayControls } from "./ShotOverlayControls";
import { EditorSubtitlePreviewBar, ShotOverlayPreview } from "./ShotOverlayPreview";
import { ShotSeamControls } from "./ShotSeamControls";
import { ShotSubtitleReviewBanner } from "./ShotSubtitleReviewBanner";
import { ShotSubtitleTimingControls } from "./ShotSubtitleTimingControls";
import { SoundscapeControls } from "./SoundscapeControls";
import { SubtitleStylePicker } from "./SubtitleStylePicker";
import { computeLiveTransitionState } from "./timeline-math";
import { useBgmPreviewSync } from "./useBgmPreviewSync";
import { useSeamPreviewAudio } from "./useSeamPreviewAudio";
import { useSoundscapePreviewAudio } from "./useSoundscapePreviewAudio";
import { useTimelinePlayback } from "./useTimelinePlayback";

function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const tenth = Math.floor((sec % 1) * 10);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${tenth}`;
}

export function EditorStage() {
  const workspace = useStudioStore((s) => s.workspace);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const updateProjectSettings = useStudioStore((s) => s.updateProjectSettings);
  const importProjectBgm = useStudioStore((s) => s.importProjectBgm);
  const clearProjectBgm = useStudioStore((s) => s.clearProjectBgm);
  const jumpToShot = useStudioStore((s) => s.jumpToShot);
  const editShot = useStudioStore((s) => s.editShot);
  const setExportModalOpen = useStudioStore((s) => s.setExportModalOpen);
  const showToast = useStudioStore((s) => s.showToast);

  const [trimPulseSeq, setTrimPulseSeq] = useState(0);
  const [selectedCueId, setSelectedCueId] = useState<string | null>(null);
  const [safeZoneVisible, setSafeZoneVisible] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const speechRef = useRef<HTMLAudioElement | null>(null);
  const bgmRef = useRef<HTMLAudioElement | null>(null);

  const epShots = useMemo(
    () => (workspace ? workspace.shots.filter((s) => s.episodeId === activeEpisodeId).sort((a, b) => a.orderIndex - b.orderIndex) : []),
    [workspace, activeEpisodeId],
  );
  const playback = useTimelinePlayback(epShots);
  const client = getDesktopClient();
  const resolveSrc = (mediaPath: string | null | undefined) => {
    if (!mediaPath || !workspace) return null;
    return mediaPath.startsWith("data:") ? mediaPath : client.mediaUrl(workspace.project.id, mediaPath);
  };

  const currentShot = playback.activeSegment?.shot ?? null;
  const currentTrim = currentShot ? resolveShotTrimWindow(currentShot) : null;
  const currentTake = workspace && currentShot ? resolvePreviewVisualTake(currentShot, workspace.takes) : null;
  const currentSpeech =
    workspace && currentShot
      ? resolveEffectiveSpeechTake(currentShot, workspace.takes, workspace.assets).take
      : null;
  const previewSrc = resolveSrc(currentTake?.mediaPath);
  const previewIsVideo = isVideoMediaPath(currentTake?.mediaPath);
  const speechSrc = resolveSrc(currentSpeech?.mediaPath);
  const bgmAsset = workspace?.project.bgmAssetId
    ? (workspace.assets.find((a) => a.id === workspace.project.bgmAssetId) ?? null)
    : null;
  const musicAssets = useMemo(
    () => (workspace ? workspace.assets.filter((a) => a.kind === "music") : []),
    [workspace],
  );
  const effectiveEpId = activeEpisodeId ?? workspace?.episodes[0]?.id ?? "";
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
  const hasActiveDialogue = Boolean(currentSpeech || currentShot?.dialogue.trim());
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
  const incomingPreview = useMemo(() => {
    if (liveTransition.type !== "dissolve" || !workspace) return { src: null as string | null, isVideo: false };
    const nextShot = epShots.find((s) => s.id === liveTransition.incomingShotId);
    const nextTake = nextShot ? resolvePreviewVisualTake(nextShot, workspace.takes) : null;
    const mp = nextTake?.mediaPath;
    return {
      src: mp ? (mp.startsWith("data:") ? mp : client.mediaUrl(workspace.project.id, mp)) : null,
      isVideo: isVideoMediaPath(mp),
    };
  }, [liveTransition, workspace, epShots, client]);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !previewIsVideo) return;
    if (Math.abs(el.playbackRate - playback.playbackRate) > 0.01) el.playbackRate = playback.playbackRate;
    if (Math.abs(el.currentTime - playback.sourceVideoTimeSec) > 0.35) el.currentTime = playback.sourceVideoTimeSec;
    if (playback.playing && !playback.inFreezeTail) void el.play().catch(() => undefined);
    else el.pause();
  }, [playback.playing, playback.inFreezeTail, playback.playbackRate, playback.sourceVideoTimeSec, currentTake?.id, previewIsVideo]);

  useEffect(() => {
    const el = speechRef.current;
    if (!el || !speechSrc) return;
    const targetSec = (currentShot?.speechOffsetSec ?? 0) + playback.offsetInShotSec;
    const endSec = currentShot?.speechTrimEndSec ?? null;
    if (endSec !== null && targetSec >= endSec) { el.pause(); return; }
    if (Math.abs(el.currentTime - targetSec) > 0.35) el.currentTime = targetSec;
    if (playback.playing) void el.play().catch(() => undefined);
    else el.pause();
  }, [playback.playing, playback.offsetInShotSec, currentSpeech?.id, currentShot?.speechOffsetSec, currentShot?.speechTrimEndSec, speechSrc]);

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
    if (!workspace || !currentShot) return;
    const res = await client.duplicateShot({ projectId: workspace.project.id, shotId: currentShot.id });
    if (res.ok && res.workspace) useStudioStore.setState({ workspace: res.workspace });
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

  const readiness = useMemo(
    () => (workspace ? evaluateEpisodeExportReadiness(workspace, activeEpisodeId) : null),
    [workspace, activeEpisodeId],
  );
  const clipBinItems = useMemo<EditorClipBinItem[]>(() => {
    if (!workspace) return [];
    return epShots.map((shot) => {
      const win = resolveShotTrimWindow(shot);
      return {
        shot, versionNumber: resolvePreviewVisualTake(shot, workspace.takes)?.versionNumber ?? null,
        isTrimmed: win.isTrimmed, trimInSec: win.trimInSec, trimOutSec: win.trimOutSec, effectiveDurationSec: win.effectiveDurationSec,
      };
    });
  }, [epShots, workspace]);

  if (!workspace || !readiness) return null;
  const isPortrait = workspace.project.aspectRatio === "9:16";

  return (
    <div className="h-full grid grid-rows-[minmax(0,1fr)_206px] min-h-0 overflow-hidden">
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

          <div className="flex-1 min-h-0 p-4 flex items-center justify-center overflow-hidden">
            <div
              className={`relative rounded-xl overflow-hidden bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-2xl flex items-center justify-center ${
                isPortrait ? "h-full max-h-[340px] aspect-[9/16]" : "w-full max-w-[600px] aspect-video"
              }`}
            >
              {previewSrc && previewIsVideo ? (
                <video ref={videoRef} key={currentTake?.id} src={previewSrc} playsInline style={liveCinematic.mediaStyle} className="w-full h-full object-contain bg-black aivora-frame-fade" />
              ) : previewSrc ? (
                <img key={`${currentShot?.id}-${currentTake?.id}`} src={previewSrc} alt={currentShot?.title ?? "预览"} style={liveCinematic.mediaStyle} className="w-full h-full object-cover aivora-frame-fade" />
              ) : (
                <div className="text-[12px] text-[var(--text-muted)]">当前镜头暂无画面</div>
              )}
              <EditorLivePreviewOverlay transition={liveTransition} incomingPreviewSrc={incomingPreview.src} incomingIsVideo={incomingPreview.isVideo} lastTriggeredSfx={lastTriggeredSfx} />
              <EditorSafeZoneOverlay visible={safeZoneVisible} aspectRatio={workspace.project.aspectRatio} flashOpacity={liveCinematic.flashOpacity} inFreezeTail={playback.inFreezeTail} />
              <ShotOverlayPreview card={currentShot?.overlayCard} offsetInShotSec={playback.offsetInShotSec} lastActionSfx={lastActionSfx} />
              <EditorSubtitlePreviewBar text={currentShot?.subtitle ?? ""} cues={currentShot?.dialogueCues} episodeCues={activeEpisode?.subtitleCues} playheadSec={playback.playheadSec} style={workspace.project.subtitleStyle} offsetInShotSec={playback.offsetInShotSec} shotDurationSec={currentTrim?.effectiveDurationSec ?? currentShot?.durationSec ?? 3} />
            </div>
          </div>

          {speechSrc && <audio ref={speechRef} key={currentSpeech?.id} src={speechSrc} />}
          {activeBgmSrc && <audio ref={bgmRef} src={activeBgmSrc} loop />}

          <div className="h-10 px-4 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-center gap-3 shrink-0">
            <button type="button" onClick={playback.resetToStart} className="aivora-pressable p-1.5 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer" title="回到片头">
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
            <button
              type="button" data-testid="editor-play-toggle" onClick={playback.togglePlay}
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

        <aside className="bg-[var(--bg-surface)] border-l border-[var(--border-subtle)] flex flex-col min-h-0 overflow-hidden">
          <div className="h-10 px-4 border-b border-[var(--border-subtle)] flex items-center text-[12px] font-semibold text-[var(--text-primary)] shrink-0">
            混音、特效、字幕与就绪检查
          </div>
          <div className="panel-scroll flex-1 p-3.5 flex flex-col gap-3.5">
            <div
              data-testid="export-readiness-card"
              className={`rounded-xl p-3 border text-[11px] flex flex-col gap-1.5 ${
                readiness.canFormalExport
                  ? "bg-[var(--accent-success-soft)] border-[var(--accent-success-border)] text-[var(--accent-success-ink)]"
                  : "bg-[var(--accent-amber-soft)] border-[var(--accent-amber-border)] text-[var(--accent-amber-ink)]"
              }`}
            >
              <div className="flex items-center justify-between gap-2 font-semibold text-[12px]">
                <span className="flex items-center gap-1.5 min-w-0">
                  {readiness.canFormalExport ? <CheckCircle2 className="w-3.5 h-3.5 text-[var(--accent-success-text)] shrink-0" /> : <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />}
                  <span className="truncate">
                    {readiness.canFormalExport ? "正片就绪，可审片导出" : !readiness.canExport ? "还有镜头缺少画面" : readiness.formalBlockingIssues.some((i) => i.reason === "有对白未配音") ? `可试片，正片缺配音（待修 ${readiness.formalBlockingIssues.length} 项）` : `可试片，正片待完善（${readiness.formalBlockingIssues.length} 项）`}
                  </span>
                </span>
                <button type="button" data-testid="open-export-modal" onClick={() => setExportModalOpen(true)} className="btn-primary h-7 px-2.5 text-[11px] shrink-0">
                  <Download className="w-3 h-3 shrink-0" />
                  <span>导出本集</span>
                </button>
              </div>
              <div className="text-[11px] opacity-90 tabular-nums">
                画面：{readiness.visualReadyCount}/{readiness.totalShots} 镜（视频 {readiness.realVideoCount} · 图 {readiness.realImageCount} · 画板 {readiness.placeholderCount}）
              </div>
              <div className="text-[11px] opacity-90 tabular-nums">
                字幕：{readiness.subtitleCount}/{readiness.totalShots} 镜 · 配音：{readiness.speechCount} 镜
              </div>
              {readiness.formalBlockingIssues.length > 0 && (
                <div className="flex flex-wrap gap-1 pt-1">
                  {readiness.formalBlockingIssues.slice(0, 6).map((issue, idx) => (
                    <button key={`${issue.shotId}-${idx}`} type="button" title={issue.suggestion} onClick={() => void jumpToShot(issue.shotId)} className="aivora-pressable px-2 py-0.5 rounded-md bg-[var(--bg-surface)]/85 hover:bg-[var(--bg-surface)] border border-[var(--accent-amber-border)] text-[var(--accent-amber-text)] font-medium cursor-pointer">
                      去修第 {issue.shotIndex} 镜：{issue.reason}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <ShotSubtitleReviewBanner shot={currentShot} onConfirm={(subtitle) => { if (currentShot) editShot({ shotId: currentShot.id, subtitle, subtitleAlignmentStatus: "aligned" }); }} />
            {currentShot && currentTrim && (
              <div data-testid="editor-shot-trim-card" className="rounded-xl p-2.5 bg-[var(--bg-inset)] border border-[var(--border-subtle)] flex flex-col gap-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-[var(--text-secondary)] flex items-center gap-1.5 font-medium truncate">
                    <Scissors className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
                    <span className="truncate">无损裁切：{currentShot.title}</span>
                  </span>
                  {currentTrim.isTrimmed && (
                    <button type="button" onClick={() => { editShot({ shotId: currentShot.id, trimInSec: 0, trimOutSec: 0 }); setTrimPulseSeq((n) => n + 1); }} className="aivora-pressable text-[10px] text-[var(--accent-primary-text)] hover:underline shrink-0 cursor-pointer">
                      重置
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-[1fr_1fr_auto] gap-2 items-center text-[11px]">
                  <label className="flex items-center gap-1 min-w-0 text-[var(--text-muted)]">
                    <span className="whitespace-nowrap shrink-0">入点</span>
                    <input
                      type="number" min={0} max={59} step={0.5} value={currentTrim.trimInSec}
                      onChange={(e) => {
                        const nextIn = Math.max(0, Number(e.target.value) || 0);
                        const nextOut = currentTrim.trimOutSec > nextIn + 0.5 ? currentTrim.trimOutSec : Number((nextIn + currentTrim.sourceDurationSec).toFixed(2));
                        editShot({ shotId: currentShot.id, trimInSec: nextIn, trimOutSec: nextOut });
                      }}
                      className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums text-[11px]"
                    />
                  </label>
                  <label className="flex items-center gap-1 min-w-0 text-[var(--text-muted)]">
                    <span className="whitespace-nowrap shrink-0">出点</span>
                    <input
                      type="number" min={0.5} max={60} step={0.5} value={currentTrim.trimOutSec}
                      onChange={(e) => {
                        const rawOut = Math.max(currentTrim.trimInSec + 0.5, Number(e.target.value) || 1);
                        editShot({ shotId: currentShot.id, trimInSec: currentTrim.trimInSec, trimOutSec: rawOut });
                      }}
                      className="w-full min-w-0 h-6 px-1.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums text-[11px]"
                    />
                  </label>
                  <span key={trimPulseSeq} className={`px-1 rounded text-right font-medium tabular-nums text-[11px] text-[var(--accent-primary-text)] whitespace-nowrap ${trimPulseSeq > 0 ? "aivora-value-pulse" : ""}`}>
                    {currentTrim.effectiveDurationSec}s
                  </span>
                </div>
              </div>
            )}

            {currentShot && (
              <ShotCinematicControls
                projectId={workspace.project.id} episodeId={effectiveEpId}
                episodeColorGrade={episodeColorGrade} shot={currentShot}
                onUpdateShot={(patch) => editShot({ shotId: currentShot.id, ...patch })}
              />
            )}

            {currentShot && (
              <ShotSeamControls
                projectId={workspace.project.id} episodeId={effectiveEpId} shot={currentShot}
                isLastShot={(playback.activeSegment?.index ?? 0) >= epShots.length - 1}
                onUpdate={(patch) => editShot({ shotId: currentShot.id, ...patch })}
              />
            )}

            <SubtitleStylePicker value={workspace.project.subtitleStyle} onChange={(subtitleStyle) => void updateProjectSettings({ subtitleStyle })} />
            {currentShot && currentTrim && (
              <ShotSubtitleTimingControls projectId={workspace.project.id} episodeId={effectiveEpId} shot={currentShot} shotDurationSec={currentTrim.effectiveDurationSec} shotStartSec={playback.activeSegment?.startSec ?? 0} episodeDurationSec={playback.totalSec} playheadSec={playback.playheadSec} hasSpeechTake={Boolean(currentSpeech)} episodeSubtitleCues={activeEpisode?.subtitleCues} onUpdateCues={(dialogueCues) => editShot({ shotId: currentShot.id, dialogueCues, subtitleAlignmentStatus: "aligned" })} onUpdateEpisodeCues={(cues, label) => void handleUpdateEpisodeSubtitleCues(cues, label)} />
            )}

            {currentShot && <ShotOverlayControls shot={currentShot} onChange={(overlayCard) => editShot({ shotId: currentShot.id, overlayCard })} />}

            <SoundscapeControls projectId={workspace.project.id} episodeId={effectiveEpId} ambiencePreset={activeEpisode?.ambiencePreset ?? "none"} ambienceVolumeDb={activeEpisode?.ambienceVolumeDb ?? -26} currentShot={currentShot} currentOffsetSec={playback.offsetInShotSec} onUpdateShotActionSfx={(shotId, actionSfxCues) => editShot({ shotId, actionSfxCues })} />

            <BgmTrackControls projectId={workspace.project.id} episodeId={effectiveEpId} projectName={workspace.project.name} stylePreset={workspace.project.stylePreset} episodeTitle={activeEpisode?.title ?? "第 1 集"} shotCount={epShots.length} activeShotIndex={playback.activeSegment?.index ?? 0} bgmCues={effectiveBgmCues} selectedCueId={selectedCueId} onSelectCue={setSelectedCueId} bgmAsset={bgmAsset} musicAssets={musicAssets} bgmCandidates={musicAssets.filter((a) => a.id !== workspace.project.bgmAssetId && !effectiveBgmCues.some((c) => c.assetId === a.id))} bgmVolumeDb={workspace.project.bgmVolumeDb} onImportBgm={(fp) => void importProjectBgm(fp)} onClearBgm={() => void clearProjectBgm()} onVolumeChange={(db) => void updateProjectSettings({ bgmVolumeDb: db })} />

            <label className="flex items-start gap-2.5 p-2.5 rounded-xl bg-[var(--bg-inset)] border border-[var(--border-subtle)] cursor-pointer">
              <input type="checkbox" checked={workspace.project.loudnessNormalize} onChange={(e) => void updateProjectSettings({ loudnessNormalize: e.target.checked })} className="mt-0.5 accent-[#10b981]" />
              <div>
                <div className="text-[12px] font-medium text-[var(--text-primary)]">自动音量均衡（-16 LUFS）</div>
                <div className="text-[11px] text-[var(--text-muted)]">导出自动校准人声与配乐音量，清晰不破音。</div>
              </div>
            </label>
          </div>
        </aside>
      </div>

      <EditorTimeline
        projectId={workspace.project.id} shots={epShots} takes={workspace.takes} segments={playback.segments}
        activeIndex={playback.activeSegment?.index ?? null} playheadSec={playback.playheadSec}
        totalSec={playback.totalSec} playing={playback.playing} seekMotion={playback.seekMotion}
        bgmAsset={bgmAsset} bgmVolumeDb={workspace.project.bgmVolumeDb}
        bgmCues={effectiveBgmCues} episodeSubtitleCues={activeEpisode?.subtitleCues} musicAssets={musicAssets} selectedCueId={selectedCueId}
        onSelectBgmCue={setSelectedCueId} onSeekTime={playback.seekToTime} onScrubStart={playback.pause}
        onTrimShot={(shotId, trimInSec, trimOutSec) => { editShot({ shotId, trimInSec, trimOutSec }); setTrimPulseSeq((n) => n + 1); }}
        onUpdateShotSubtitleCues={(shotId, dialogueCues) => editShot({ shotId, dialogueCues, subtitleAlignmentStatus: "aligned" })}
        onUpdateEpisodeSubtitleCues={(cues) => void handleUpdateEpisodeSubtitleCues(cues)}
        onReorderShots={(ids) => void handleReorderShots(ids)}
        onSplitCurrentShot={() => void handleSplitCurrentShot()}
        onDuplicateCurrentShot={() => void handleDuplicateCurrentShot()}
        canSplitCurrentShot={canSplitCurrentShot}
      />
    </div>
  );
}
