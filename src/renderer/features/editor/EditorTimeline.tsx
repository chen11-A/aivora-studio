import { previewTransitions } from "@shared/batch-transitions";
import { TransitionReview } from "./TransitionReview";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { resolveEffectiveSpeechTake, resolvePreviewVisualTake } from "@shared/media-selection";
import type { SeamContinuityAudit } from "@shared/seam-continuity-audit";
import type {
  Asset,
  EpisodeBgmCue,
  EpisodeSubtitleCue,
  Shot,
  ShotActionSfx,
  ShotTimedCue,
  Take,
} from "@shared/types/domain";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useStudioStore } from "../../store/useStudioStore";
import { EditorCutSeamStrip } from "./EditorCutSeamStrip";
import { EditorTimelineTracks } from "./EditorTimelineTracks";
import {
  BASE_PX_PER_SEC,
  LABEL_OFFSET_PX,
  computeCursorCenteredZoom,
  computePlayheadX,
  computeSegmentLayouts,
  locateTimeAtX,
} from "./timeline-math";
import { EditorTimelineToolbar, TimelineTimecodeRuler } from "./TimelineRulerAndFilmstrip";
import { usePlayheadDomBinding, type PlayheadClockBus, type ShuttleSpeed } from "./usePlayheadClock";
import type { TimelineSegment } from "./useTimelinePlayback";

function fmtTime(sec: number): string {
  const totalTenths = Math.max(0, Math.round(sec * 10));
  const m = Math.floor(totalTenths / 600);
  const s = Math.floor((totalTenths % 600) / 10);
  const tenth = totalTenths % 10;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${tenth}`;
}

export const EditorTimeline = memo(function EditorTimeline(props: {
  projectId: string;
  stepFps?: number;
  shots: Shot[];
  takes: Take[];
  segments: TimelineSegment[];
  activeIndex: number | null;
  playheadSec: number;
  totalSec: number;
  playing?: boolean;
  shuttleSpeed?: ShuttleSpeed;
  clockBus?: PlayheadClockBus;
  seekMotion?: "glide" | "instant";
  bgmAsset: Asset | null;
  bgmVolumeDb: number;
  bgmCues?: EpisodeBgmCue[];
  episodeSubtitleCues?: EpisodeSubtitleCue[];
  musicAssets?: Asset[];
  selectedCueId?: string | null;
  srtRippleEnabled?: boolean;
  onToggleSrtRipple?: () => void;
  onResizeHeightDelta?: (deltaY: number) => void;
  heightPx?: number;
  onSelectBgmCue?: (cueId: string) => void;
  onSelectClipShot?: (shotId: string) => void;
  onTrimShot?: (shotId: string, trimInSec: number, trimOutSec: number) => void;
  onRollTrimShots?: (
    left: { shotId: string; trimInSec: number; trimOutSec: number },
    right: { shotId: string; trimInSec: number; trimOutSec: number },
  ) => void;
  onUpdateActionSfxCues?: (shotId: string, actionSfxCues: ShotActionSfx[]) => void;
  onUpdateShotSubtitleCues?: (shotId: string, dialogueCues: ShotTimedCue[]) => void;
  onUpdateEpisodeSubtitleCues?: (cues: EpisodeSubtitleCue[]) => void;
  onReorderShots?: (orderedShotIds: string[]) => void;
  onSplitCurrentShot?: () => void;
  onDuplicateCurrentShot?: () => void;
  canSplitCurrentShot?: boolean;
  seamAudits?: SeamContinuityAudit[];
  activeSeamIndex?: number | null;
  onPlaySeam?: (cutTimeSec: number, seamIndex: number) => void;
  onSeekTime: (sec: number, motion?: "glide" | "instant") => void;
  onScrubStart?: () => void;
}) {
  const {
    projectId,
    takes,
    segments,
    activeIndex,
    playheadSec,
    totalSec,
    playing = false,
    shuttleSpeed = 1,
    clockBus,
    seekMotion = "glide",
    bgmAsset,
    bgmVolumeDb,
    bgmCues = [],
    episodeSubtitleCues = [],
    musicAssets = [],
    selectedCueId = null,
    srtRippleEnabled = false,
    onToggleSrtRipple,
    onResizeHeightDelta,
    heightPx = 236,
    onSelectBgmCue,
    onSelectClipShot,
    onTrimShot,
    onRollTrimShots,
    onUpdateActionSfxCues,
    onUpdateShotSubtitleCues,
    onUpdateEpisodeSubtitleCues,
    onReorderShots,
    onSplitCurrentShot,
    onDuplicateCurrentShot,
    canSplitCurrentShot = false,
    seamAudits = [],
    activeSeamIndex = null,
    onPlaySeam,
    onSeekTime,
    onScrubStart,
  } = props;

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const trackAreaRef = useRef<HTMLDivElement | null>(null);
  const playheadElRef = useRef<HTMLDivElement | null>(null);
  const smpteElRef = useRef<HTMLSpanElement | null>(null);
  const heightDragRef = useRef<number | null>(null);
  const pointerStateRef = useRef<{ active: boolean; startX: number; dragged: boolean }>({
    active: false,
    startX: 0,
    dragged: false,
  });
  const [scrubbing, setScrubbing] = useState(false);
  const zoomKey = `aivora.timeline-zoom.v1.${projectId}.${props.shots[0]?.episodeId ?? "empty"}`;
  const readZoom = (key: string) => { try { const value = Number(localStorage.getItem(key)); return value >= 0.25 && value <= 3 ? value : 1; } catch { return 1; } };
  const [zoom, setZoom] = useState(() => readZoom(zoomKey));
  const zoomKeyRef = useRef(zoomKey);
  useEffect(() => {
    if (zoomKeyRef.current !== zoomKey) { zoomKeyRef.current = zoomKey; setZoom(readZoom(zoomKey)); return; }
    try { localStorage.setItem(zoomKey, String(zoom)); } catch { /* storage may be unavailable */ }
  }, [zoomKey, zoom]);
  const [pendingScrollLeft, setPendingScrollLeft] = useState<number | null>(null);
  const [trimHint, setTrimHint] = useState<string | null>(null);
  const [selectedShotIds, setSelectedShotIds] = useState<Set<string>>(() => new Set());

  const undoCount = useEditHistoryStore((s) => s.undoStack.length);
  const redoCount = useEditHistoryStore((s) => s.redoStack.length);
  const undo = useEditHistoryStore((s) => s.undo);
  const redo = useEditHistoryStore((s) => s.redo);
  const [review, setReview] = useState<ReturnType<typeof previewTransitions> | null>(null);
  useEffect(() => { setReview(null); setSelectedShotIds(new Set()); }, [zoomKey]);
  const showToast = useStudioStore((s) => s.showToast);

  const { layouts, trackTotalWidth, pxPerSec } = useMemo(
    () => computeSegmentLayouts(segments, zoom),
    [segments, zoom],
  );

  usePlayheadDomBinding({
    clockBus,
    layouts,
    playheadElRef,
    smpteElRef,
    stepFps: props.stepFps,
    scrollContainerRef,
  });

  useEffect(() => {
    if (pendingScrollLeft !== null && scrollContainerRef.current) {
      scrollContainerRef.current.scrollLeft = pendingScrollLeft;
      setPendingScrollLeft(null);
    }
  }, [pendingScrollLeft, zoom]);

  const workspaceAssets = useStudioStore((s) => s.workspace?.assets ?? []);

  const { activeVersionByShotId, visualMediaByShotId, sourceMediaDurationByShotId } = useMemo(() => {
    const versionMap = new Map<string, number | null>();
    const mediaMap = new Map<string, string | null>();
    const durMap = new Map<string, number | null>();
    for (const seg of segments) {
      const tk = resolvePreviewVisualTake(seg.shot, takes);
      versionMap.set(seg.shot.id, tk ? tk.versionNumber : null);
      mediaMap.set(seg.shot.id, tk?.mediaPath ?? null);
      durMap.set(seg.shot.id, tk?.durationSec ?? null);
    }
    return {
      activeVersionByShotId: versionMap,
      visualMediaByShotId: mediaMap,
      sourceMediaDurationByShotId: durMap,
    };
  }, [segments, takes]);

  const speechMediaByShotId = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const seg of segments) {
      const tk = resolveEffectiveSpeechTake(seg.shot, takes, workspaceAssets).take;
      map.set(seg.shot.id, tk?.mediaPath ?? null);
    }
    return map;
  }, [segments, takes, workspaceAssets]);

  const playheadX = computePlayheadX(layouts, playheadSec);

  function clientXToTimeSec(clientX: number): number {
    const el = trackAreaRef.current;
    if (!el || layouts.length === 0) return 0;
    const rect = el.getBoundingClientRect();
    const localX = Math.max(0, clientX - rect.left - LABEL_OFFSET_PX);
    return locateTimeAtX(layouts, localX, totalSec);
  }

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (totalSec <= 0) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const rect = trackAreaRef.current?.getBoundingClientRect();
    if (!rect || e.clientX - rect.left < LABEL_OFFSET_PX - 6) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    pointerStateRef.current = { active: true, startX: e.clientX, dragged: false };
    onScrubStart?.();
    onSeekTime(clientXToTimeSec(e.clientX), "glide");
  }

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const st = pointerStateRef.current;
    if (!st.active) return;
    if (!st.dragged && Math.abs(e.clientX - st.startX) >= 3) {
      st.dragged = true;
      setScrubbing(true);
    }
    if (st.dragged) {
      onSeekTime(clientXToTimeSec(e.clientX), "instant");
    }
  }

  function finishPointer(e?: React.PointerEvent<HTMLDivElement>) {
    pointerStateRef.current.active = false;
    pointerStateRef.current.dragged = false;
    setScrubbing(false);
    if (e && e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  function handleWheelZoom(e: React.WheelEvent<HTMLDivElement>) {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const scroller = scrollContainerRef.current;
    const rect = scroller?.getBoundingClientRect();
    const deltaZoom = e.deltaY < 0 ? 0.25 : -0.25;
    const { nextZoom, nextScrollLeft } = computeCursorCenteredZoom({
      currentZoom: zoom,
      deltaZoom,
      cursorClientX: e.clientX,
      containerLeftX: rect?.left ?? 0,
      currentScrollLeft: scroller?.scrollLeft ?? 0,
    });
    setZoom(nextZoom);
    setPendingScrollLeft(nextScrollLeft);
  }

  function fitTimelineToView() {
    const availW = (scrollContainerRef.current?.clientWidth ?? 900) - LABEL_OFFSET_PX - 40;
    if (totalSec <= 0 || availW <= 120) {
      setZoom(1);
      return;
    }
    const idealZoom = availW / (totalSec * BASE_PX_PER_SEC);
    setZoom(Number(Math.max(0.25, Math.min(3, idealZoom)).toFixed(2)));
  }

  const clipClickDepsRef = useRef({ onSeekTime, onSelectClipShot });
  clipClickDepsRef.current = { onSeekTime, onSelectClipShot };
  const handleClipClick = useCallback((shotId: string, additive: boolean, timeSec: number) => {
    const { onSeekTime: seek, onSelectClipShot: selectShot } = clipClickDepsRef.current;
    if (!additive) {
      seek(timeSec, "instant");
      selectShot?.(shotId);
      setSelectedShotIds((prev) => (prev.size > 0 ? new Set() : prev));
      return;
    }
    selectShot?.(shotId);
    setSelectedShotIds((prev) => {
      const next = new Set(prev);
      if (next.has(shotId)) next.delete(shotId);
      else next.add(shotId);
      return next;
    });
  }, []);

  function applyBatchTransition(seamTransitionType: NonNullable<Shot["seamTransitionType"]>) {
    if (selectedShotIds.size === 0) return;
    const { workspace, activeEpisodeId } = useStudioStore.getState();
    if (!workspace || !activeEpisodeId || workspace.project.id !== projectId || props.shots[0]?.episodeId !== activeEpisodeId) {
      showToast("当前分集已变化，请重新选镜。");
      return;
    }
    setReview(previewTransitions(workspace, activeEpisodeId, selectedShotIds, seamTransitionType));
  }

  const useInstantPlayhead = scrubbing || playing || seekMotion === "instant";

  return (
    <section
      className="relative bg-[var(--bg-surface)] border-t border-[var(--border-subtle)] flex flex-col min-h-0 overflow-hidden select-none"
      data-testid="editor-timeline"
    >
      {onResizeHeightDelta && (
        <div
          role="separator"
          tabIndex={0}
          aria-label="时间轴高度"
          aria-orientation="horizontal"
          aria-valuemin={196} aria-valuemax={360} aria-valuenow={heightPx}
          data-testid="timeline-height-resizer"
          title="上下拖拽调节时间轴高度"
          onKeyDown={(e) => {
            const delta = e.key === "ArrowUp" ? 12 : e.key === "ArrowDown" ? -12 : e.key === "Home" ? 196 - heightPx : e.key === "End" ? 360 - heightPx : null;
            if (delta !== null) { e.preventDefault(); e.stopPropagation(); onResizeHeightDelta(delta); }
          }}
          onDoubleClick={() => onResizeHeightDelta(236 - heightPx)}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            heightDragRef.current = e.clientY;
          }}
          onPointerMove={(e) => {
            if (heightDragRef.current === null) return;
            const dy = heightDragRef.current - e.clientY;
            if (Math.abs(dy) >= 2) {
              heightDragRef.current = e.clientY;
              onResizeHeightDelta(dy);
            }
          }}
          onPointerUp={(e) => {
            heightDragRef.current = null;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
          }}
          className="absolute top-0 left-0 right-0 h-1.5 cursor-row-resize hover:bg-[var(--accent-primary)]/40 z-30"
        />
      )}

      {review && <TransitionReview preview={review} close={() => setReview(null)}
        saved={() => { setReview(null); setSelectedShotIds(new Set()); }} />}

      <EditorTimelineToolbar
        zoom={zoom}
        totalSecFormatted={fmtTime(totalSec)}
        trimHint={trimHint}
        selectedCount={selectedShotIds.size}
        srtRippleEnabled={srtRippleEnabled}
        canSplitCurrentShot={canSplitCurrentShot}
        hasActiveShot={activeIndex !== null}
        undoCount={undoCount}
        redoCount={redoCount}
        onToggleSrtRipple={onToggleSrtRipple}
        onSplitCurrentShot={onSplitCurrentShot}
        onDuplicateCurrentShot={onDuplicateCurrentShot}
        onUndo={() => void undo()}
        onRedo={() => void redo()}
        onZoomOut={() => setZoom((z) => Number(Math.max(0.25, z - 0.25).toFixed(2)))}
        onZoomIn={() => setZoom((z) => Number(Math.min(3, z + 0.25).toFixed(2)))}
        onFitView={fitTimelineToView}
        onBatchTransition={applyBatchTransition}
        onClearSelection={() => setSelectedShotIds(new Set())}
      />

      <div
        ref={scrollContainerRef}
        onWheel={handleWheelZoom}
        className="flex-1 min-h-0 overflow-x-auto overflow-y-auto px-3 py-1.5"
      >
        <div
          ref={trackAreaRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishPointer}
          onPointerCancel={finishPointer}
          onLostPointerCapture={() => finishPointer()}
          className={`relative flex flex-col gap-1 ${scrubbing ? "cursor-grabbing" : "cursor-pointer"}`}
          style={{ minWidth: `${trackTotalWidth + 80}px` }}
        >
          {totalSec > 0 && (
            <div
              ref={playheadElRef}
              aria-hidden="true"
              data-testid="timeline-playhead"
              data-motion={useInstantPlayhead ? "instant" : "glide"}
              className="pointer-events-none absolute top-0 bottom-0 left-0 w-0.5 bg-[var(--accent-danger)] z-20"
              style={{
                transform: `translate3d(${LABEL_OFFSET_PX + playheadX}px, 0, 0)`,
                transition: useInstantPlayhead ? "none" : "transform var(--dur-fast) var(--ease-spring)",
                willChange: "transform",
              }}
            >
              <span
                className="absolute -top-0.5 -left-[4px] w-[10px] h-[10px] rounded-full bg-[var(--accent-danger)] shadow-sm ring-2 ring-[var(--bg-surface)] transition-transform duration-[var(--dur-press)] ease-[var(--ease-out)]"
                style={{ transform: scrubbing ? "scale(1.28)" : "scale(1)" }}
              />
            </div>
          )}

          <TimelineTimecodeRuler stepFps={props.stepFps}
            totalSec={totalSec}
            pxPerSec={pxPerSec}
            playheadSec={playheadSec}
            playing={playing}
            shuttleSpeed={shuttleSpeed}
            smpteElRef={smpteElRef}
          />

          {onPlaySeam && segments.length > 1 && (
            <EditorCutSeamStrip
              segments={segments}
              layouts={layouts}
              seamAudits={seamAudits}
              activeSeamIndex={activeSeamIndex}
              onPlaySeam={onPlaySeam}
            />
          )}

          <EditorTimelineTracks
            projectId={projectId}
            segments={segments}
            layouts={layouts}
            pxPerSec={pxPerSec}
            activeVersionByShotId={activeVersionByShotId}
            visualMediaByShotId={visualMediaByShotId}
            sourceMediaDurationByShotId={sourceMediaDurationByShotId}
            speechMediaByShotId={speechMediaByShotId}
            activeIndex={activeIndex}
            selectedShotIds={selectedShotIds}
            bgmAsset={bgmAsset}
            bgmVolumeDb={bgmVolumeDb}
            bgmCues={bgmCues}
            episodeSubtitleCues={episodeSubtitleCues}
            musicAssets={musicAssets}
            selectedCueId={selectedCueId}
            onSelectBgmCue={onSelectBgmCue}
            onClipClick={handleClipClick}
            onTrimShot={onTrimShot}
            onRollTrimShots={onRollTrimShots}
            onUpdateActionSfxCues={onUpdateActionSfxCues}
            onUpdateShotSubtitleCues={onUpdateShotSubtitleCues}
            onUpdateEpisodeSubtitleCues={onUpdateEpisodeSubtitleCues}
            onReorderShots={onReorderShots}
            onTrimDragActiveChange={setTrimHint}
          />
        </div>
      </div>
    </section>
  );
}, (prev, next) => {
  const skipPlayhead = Boolean(prev.playing && next.playing && prev.clockBus && prev.clockBus === next.clockBus);
  for (const key of Object.keys(next) as Array<keyof typeof next>) {
    if (key === "playheadSec" && skipPlayhead) continue;
    if (!Object.is(prev[key], next[key])) return false;
  }
  return true;
});
