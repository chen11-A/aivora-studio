import { useMemo, useRef, useState } from "react";
import { Copy, Maximize2, Redo2, Scissors, Undo2, ZoomIn, ZoomOut } from "lucide-react";
import { resolveEffectiveSpeechTake, resolvePreviewVisualTake } from "@shared/media-selection";
import type { SeamContinuityAudit } from "@shared/seam-continuity-audit";
import type { Asset, EpisodeBgmCue, EpisodeSubtitleCue, Shot, ShotTimedCue, Take } from "@shared/types/domain";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useStudioStore } from "../../store/useStudioStore";
import { EditorCutSeamStrip } from "./EditorCutSeamStrip";
import { EditorTimelineTracks } from "./EditorTimelineTracks";
import {
  BASE_PX_PER_SEC,
  LABEL_OFFSET_PX,
  computePlayheadX,
  computeSegmentLayouts,
  locateTimeAtX,
} from "./timeline-math";
import type { TimelineSegment } from "./useTimelinePlayback";

function fmtTime(sec: number): string {
  const totalTenths = Math.max(0, Math.round(sec * 10));
  const m = Math.floor(totalTenths / 600);
  const s = Math.floor((totalTenths % 600) / 10);
  const tenth = totalTenths % 10;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${tenth}`;
}

export function EditorTimeline(props: {
  projectId: string;
  shots: Shot[];
  takes: Take[];
  segments: TimelineSegment[];
  activeIndex: number | null;
  playheadSec: number;
  totalSec: number;
  playing?: boolean;
  seekMotion?: "glide" | "instant";
  bgmAsset: Asset | null;
  bgmVolumeDb: number;
  bgmCues?: EpisodeBgmCue[];
  episodeSubtitleCues?: EpisodeSubtitleCue[];
  musicAssets?: Asset[];
  selectedCueId?: string | null;
  onSelectBgmCue?: (cueId: string) => void;
  onTrimShot?: (shotId: string, trimInSec: number, trimOutSec: number) => void;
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
    seekMotion = "glide",
    bgmAsset,
    bgmVolumeDb,
    bgmCues = [],
    episodeSubtitleCues = [],
    musicAssets = [],
    selectedCueId = null,
    onSelectBgmCue,
    onTrimShot,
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
  const pointerStateRef = useRef<{ active: boolean; startX: number; dragged: boolean }>({
    active: false,
    startX: 0,
    dragged: false,
  });
  const [scrubbing, setScrubbing] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [trimHint, setTrimHint] = useState<string | null>(null);

  const undoCount = useEditHistoryStore((s) => s.undoStack.length);
  const redoCount = useEditHistoryStore((s) => s.redoStack.length);
  const undo = useEditHistoryStore((s) => s.undo);
  const redo = useEditHistoryStore((s) => s.redo);

  const { layouts, trackTotalWidth, pxPerSec } = useMemo(
    () => computeSegmentLayouts(segments, zoom),
    [segments, zoom],
  );

  const workspaceAssets = useStudioStore((s) => s.workspace?.assets ?? []);

  const { activeVersionByShotId, sourceMediaDurationByShotId } = useMemo(() => {
    const versionMap = new Map<string, number | null>();
    const durMap = new Map<string, number | null>();
    for (const seg of segments) {
      const tk = resolvePreviewVisualTake(seg.shot, takes);
      versionMap.set(seg.shot.id, tk ? tk.versionNumber : null);
      durMap.set(seg.shot.id, tk?.durationSec ?? null);
    }
    return { activeVersionByShotId: versionMap, sourceMediaDurationByShotId: durMap };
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

  function fitTimelineToView() {
    const availW = (scrollContainerRef.current?.clientWidth ?? 900) - LABEL_OFFSET_PX - 40;
    if (totalSec <= 0 || availW <= 120) {
      setZoom(1);
      return;
    }
    const idealZoom = availW / (totalSec * BASE_PX_PER_SEC);
    setZoom(Number(Math.max(0.25, Math.min(3, idealZoom)).toFixed(2)));
  }

  const useInstantPlayhead = scrubbing || playing || seekMotion === "instant";

  return (
    <section
      className="bg-[var(--bg-surface)] border-t border-[var(--border-subtle)] flex flex-col min-h-0 overflow-hidden select-none"
      data-testid="editor-timeline"
    >
      <div className="h-8 px-2 sm:px-3 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)] shrink-0 overflow-x-auto">
        <div className="flex items-center gap-2 min-w-0 shrink-0 md:shrink">
          <span className="hidden md:inline truncate">
            四轨时间轴 · 拖手柄调序，左右缘裁切，S 键拆镜
          </span>
          {trimHint && (
            <span
              data-testid="timeline-trim-hint"
              className="px-1.5 py-0.5 rounded bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] text-[10px] font-medium tabular-nums shrink-0"
            >
              {trimHint}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0 whitespace-nowrap">
          {onSplitCurrentShot && (
            <button
              type="button"
              data-testid="btn-timeline-split"
              disabled={!canSplitCurrentShot}
              onClick={onSplitCurrentShot}
              title="在播放头位置将当前镜头无损拆分为前后两镜 (快捷键 S)"
              className="aivora-pressable h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] disabled:opacity-40 text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed"
            >
              <Scissors className="w-3 h-3 text-amber-400" />
              <span className="text-[10px]">拆镜</span>
            </button>
          )}
          {onDuplicateCurrentShot && (
            <button
              type="button"
              data-testid="btn-timeline-duplicate"
              disabled={activeIndex === null}
              onClick={onDuplicateCurrentShot}
              title="复制当前镜头并插入到下一位"
              className="aivora-pressable h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] disabled:opacity-40 text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed"
            >
              <Copy className="w-3 h-3 text-sky-400" />
              <span className="text-[10px]">复制</span>
            </button>
          )}
          <span className="w-px h-3.5 bg-[var(--border-subtle)] mx-0.5" />
          <button
            type="button"
            data-testid="btn-editor-undo"
            disabled={undoCount === 0}
            onClick={() => void undo()}
            title="撤销上一步剪辑操作 (Ctrl+Z)"
            className="aivora-pressable h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] disabled:opacity-40 text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed"
          >
            <Undo2 className="w-3 h-3" />
            <span className="hidden sm:inline text-[10px]">撤销</span>
          </button>
          <button
            type="button"
            data-testid="btn-editor-redo"
            disabled={redoCount === 0}
            onClick={() => void redo()}
            title="重做剪辑操作 (Ctrl+Y)"
            className="aivora-pressable h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] disabled:opacity-40 text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed"
          >
            <Redo2 className="w-3 h-3" />
            <span className="hidden sm:inline text-[10px]">重做</span>
          </button>
          <span className="w-px h-3.5 bg-[var(--border-subtle)] mx-0.5" />
          <button
            type="button"
            data-testid="timeline-zoom-out"
            onClick={() => setZoom((z) => Number(Math.max(0.25, z - 0.25).toFixed(2)))}
            title="缩小时间轴"
            className="aivora-pressable h-6 w-6 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center cursor-pointer"
          >
            <ZoomOut className="w-3 h-3" />
          </button>
          <span data-testid="timeline-zoom-label" className="hidden sm:inline w-9 text-center text-[10px] tabular-nums text-[var(--text-secondary)]">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            data-testid="timeline-zoom-in"
            onClick={() => setZoom((z) => Number(Math.min(3, z + 0.25).toFixed(2)))}
            title="放大时间轴"
            className="aivora-pressable h-6 w-6 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center cursor-pointer"
          >
            <ZoomIn className="w-3 h-3" />
          </button>
          <button
            type="button"
            data-testid="timeline-zoom-fit"
            onClick={fitTimelineToView}
            title="自动适配全集视野"
            className="aivora-pressable h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] text-[10px] text-[var(--text-secondary)] inline-flex items-center gap-0.5 cursor-pointer"
          >
            <Maximize2 className="w-2.5 h-2.5" />
            <span>适配</span>
          </button>
          <span className="tabular-nums pl-1.5 border-l border-[var(--border-subtle)]">
            <span className="hidden sm:inline">总时长：</span>
            {fmtTime(totalSec)}
          </span>
        </div>
      </div>

      <div ref={scrollContainerRef} className="flex-1 min-h-0 overflow-x-auto overflow-y-hidden px-3 py-2">
        <div
          ref={trackAreaRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={finishPointer}
          onPointerCancel={finishPointer}
          onLostPointerCapture={() => finishPointer()}
          className={`relative flex flex-col gap-1.5 ${scrubbing ? "cursor-grabbing" : "cursor-pointer"}`}
          style={{ minWidth: `${trackTotalWidth + 80}px` }}
        >
          {totalSec > 0 && (
            <div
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
                className="absolute -top-1 -left-[4px] w-[10px] h-[10px] rounded-full bg-[var(--accent-danger)] shadow-sm ring-2 ring-[var(--bg-surface)] transition-transform duration-[var(--dur-press)] ease-[var(--ease-out)]"
                style={{ transform: scrubbing ? "scale(1.28)" : "scale(1)" }}
              />
            </div>
          )}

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
            sourceMediaDurationByShotId={sourceMediaDurationByShotId}
            speechMediaByShotId={speechMediaByShotId}
            activeIndex={activeIndex}
            bgmAsset={bgmAsset}
            bgmVolumeDb={bgmVolumeDb}
            bgmCues={bgmCues}
            episodeSubtitleCues={episodeSubtitleCues}
            musicAssets={musicAssets}
            selectedCueId={selectedCueId}
            onSelectBgmCue={onSelectBgmCue}
            onTrimShot={onTrimShot}
            onUpdateShotSubtitleCues={onUpdateShotSubtitleCues}
            onUpdateEpisodeSubtitleCues={onUpdateEpisodeSubtitleCues}
            onReorderShots={onReorderShots}
            onTrimDragActiveChange={setTrimHint}
          />
        </div>
      </div>
    </section>
  );
}
