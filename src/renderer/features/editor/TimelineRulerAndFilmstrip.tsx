import { memo, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Copy, Link2, Maximize2, Redo2, Scissors, Undo2, ZoomIn, ZoomOut } from "lucide-react";
import type { Shot, ShotActionSfx } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { formatSmpteTimecode } from "./timeline-math";
import type { ShuttleSpeed } from "./usePlayheadClock";

const filmstripMemoryCache = new Map<string, string | null>();

export function clearFilmstripMemoryCache(): void {
  filmstripMemoryCache.clear();
}

/**
 * Top frame-accurate SMPTE (`MM:SS:FF` @ 30fps) timecode ruler with adaptive tick intervals
 * and live shuttle speed badge (`-4x..-1x / 2x..4x`).
 */
export const TimelineTimecodeRuler = memo(function TimelineTimecodeRuler(props: {
  totalSec: number;
  pxPerSec: number;
  playheadSec: number;
  playing?: boolean;
  shuttleSpeed?: ShuttleSpeed;
  stepFps?: number;
  smpteElRef?: RefObject<HTMLSpanElement | null>;
}) {
  const { totalSec, pxPerSec, playheadSec, shuttleSpeed = 1, smpteElRef } = props;

  const { majorStepSec, minorStepSec } = useMemo(() => {
    if (pxPerSec >= 110) return { majorStepSec: 1, minorStepSec: 0.25 };
    if (pxPerSec >= 60) return { majorStepSec: 2, minorStepSec: 0.5 };
    if (pxPerSec >= 30) return { majorStepSec: 5, minorStepSec: 1 };
    return { majorStepSec: 10, minorStepSec: 2 };
  }, [pxPerSec]);

  const ticks = useMemo(() => {
    if (totalSec <= 0) return [];
    const list: Array<{ sec: number; x: number; major: boolean }> = [];
    const maxSec = Math.ceil(totalSec / minorStepSec) * minorStepSec;
    const steps = Math.min(400, Math.round(maxSec / minorStepSec));
    for (let i = 0; i <= steps; i += 1) {
      const sec = Number((i * minorStepSec).toFixed(3));
      if (sec > totalSec + 0.01) break;
      const isMajor = Math.abs(sec % majorStepSec) < 1e-3 || Math.abs((sec % majorStepSec) - majorStepSec) < 1e-3;
      list.push({ sec, x: sec * pxPerSec, major: isMajor });
    }
    return list;
  }, [totalSec, pxPerSec, majorStepSec, minorStepSec]);

  return (
    <div className="grid grid-cols-[64px_minmax(0,1fr)] items-end gap-2 h-5 border-b border-[var(--border-subtle)]/75 pb-0.5">
      <div className="flex items-center gap-1 min-w-0">
        <span
          ref={smpteElRef}
          data-testid="timeline-smpte-readout"
          title={`审看时间轴 ${props.stepFps ?? 30}fps (MM:SS:FF)。源素材裁点以秒显示，源帧率可能不同。`}
          className="text-[10px] font-mono font-medium tabular-nums text-[var(--text-secondary)] truncate"
        >
          {formatSmpteTimecode(playheadSec, props.stepFps)}
        </span>
        {shuttleSpeed !== 1 && (
          <span
            data-testid="timeline-shuttle-badge"
            className="px-1 rounded bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] text-[9px] font-semibold tabular-nums shrink-0"
          >
            {shuttleSpeed > 0 ? `+${shuttleSpeed}x` : `${shuttleSpeed}x`}
          </span>
        )}
      </div>
      <div
        data-testid="timeline-timecode-ruler"
        title="点击或拖动标尺跳转游标时间"
        className="relative h-full w-full overflow-hidden"
      >
        {ticks.map((t) => (
          <div
            key={t.sec}
            style={{ left: `${t.x}px` }}
            className="pointer-events-none absolute bottom-0 flex flex-col items-start"
          >
            {t.major && (
              <span className="text-[9px] font-mono tabular-nums text-[var(--text-muted)] leading-none mb-0.5 pl-0.5 whitespace-nowrap">
                {formatSmpteTimecode(t.sec, 30)}
              </span>
            )}
            <span
              className={`w-px ${
                t.major ? "h-2 bg-[var(--border-strong)]" : "h-1 bg-[var(--border-subtle)]"
              }`}
            />
          </div>
        ))}
      </div>
    </div>
  );
}, (prev, next) =>
  prev.totalSec === next.totalSec &&
  prev.pxPerSec === next.pxPerSec &&
  prev.shuttleSpeed === next.shuttleSpeed &&
  prev.stepFps === next.stepFps &&
  prev.smpteElRef === next.smpteElRef &&
  prev.playing === next.playing &&
  ((prev.playing && next.playing && Boolean(next.smpteElRef)) || prev.playheadSec === next.playheadSec),
);

/**
 * Renders cached WebP/JPEG filmstrip thumbnails behind a video clip on the NLE timeline.
 */
export function TimelineClipFilmstrip(props: {
  projectId: string;
  mediaPath: string | null | undefined;
  widthPx: number;
  trimInSec: number;
  trimOutSec: number;
}) {
  const { projectId, mediaPath, widthPx, trimInSec, trimOutSec } = props;
  const tileCount = Math.max(2, Math.min(6, Math.round(widthPx / 72)));
  const cacheKey = mediaPath
    ? `${projectId}|${mediaPath}|${tileCount}|${trimInSec.toFixed(1)}|${trimOutSec.toFixed(1)}`
    : "";

  const [spriteUrl, setSpriteUrl] = useState<string | null>(() =>
    cacheKey && filmstripMemoryCache.has(cacheKey)
      ? (filmstripMemoryCache.get(cacheKey) ?? null)
      : null,
  );

  useEffect(() => {
    if (!cacheKey || !mediaPath || mediaPath.startsWith("data:") || mediaPath.endsWith(".svg")) {
      setSpriteUrl(null);
      return;
    }
    if (filmstripMemoryCache.has(cacheKey)) {
      setSpriteUrl(filmstripMemoryCache.get(cacheKey) ?? null);
      return;
    }
    let cancelled = false;
    const client = getDesktopClient();
    void client
      .getMediaFilmstrip({
        projectId,
        mediaPath,
        tileCount,
        trimInSec,
        trimOutSec,
      })
      .then((res) => {
        const url =
          res.ok && res.spriteMediaPath ? client.mediaUrl(projectId, res.spriteMediaPath) : null;
        filmstripMemoryCache.set(cacheKey, url);
        if (!cancelled) setSpriteUrl(url);
      })
      .catch(() => {
        filmstripMemoryCache.set(cacheKey, null);
      });
    return () => {
      cancelled = true;
    };
  }, [cacheKey, projectId, mediaPath, tileCount, trimInSec, trimOutSec]);

  if (!spriteUrl) return null;
  return (
    <div
      aria-hidden="true"
      data-testid="timeline-clip-filmstrip"
      style={{
        backgroundImage: `url("${spriteUrl}")`,
        backgroundSize: "100% 100%",
        backgroundRepeat: "no-repeat",
      }}
      className="pointer-events-none absolute inset-0 opacity-30 mix-blend-luminosity"
    />
  );
}

/**
 * Renders in-shot `actionSfxCues` as horizontally draggable timing pins inside a timeline clip.
 */
export function TimelineActionSfxMarkers(props: {
  clipIndex: number;
  shotId: string;
  durationSec: number;
  pxPerSec: number;
  cues: ReadonlyArray<ShotActionSfx>;
  onUpdateCues?: (shotId: string, nextCues: ShotActionSfx[]) => void;
  onHintChange?: (hint: string | null) => void;
}) {
  const { clipIndex, shotId, durationSec, pxPerSec, cues, onUpdateCues, onHintChange } = props;
  const dragRef = useRef<{
    cueIdx: number;
    startX: number;
    origOffset: number;
  } | null>(null);

  if (cues.length === 0) return null;

  return (
    <>
      {cues.map((cue, cueIdx) => {
        const clampedOffset = Math.max(0, Math.min(durationSec, cue.offsetSec));
        const leftPx = Math.round(clampedOffset * pxPerSec);
        return (
          <div
            key={cue.id}
            role="slider"
            tabIndex={0}
            aria-label={`动作音效 ${cue.kind} 时间点`}
            aria-valuenow={clampedOffset}
            data-testid={`timeline-sfx-marker-${clipIndex}-${cueIdx}`}
            title={`动作音效 ${cue.kind} @ ${clampedOffset.toFixed(3)}s（左右拖拽调整触发时刻）`}
            style={{ left: `${leftPx}px` }}
            onPointerDown={(e) => {
              if (!onUpdateCues) return;
              e.stopPropagation();
              e.currentTarget.setPointerCapture(e.pointerId);
              dragRef.current = { cueIdx, startX: e.clientX, origOffset: clampedOffset };
              onHintChange?.(`音效 ${cue.kind} @ ${clampedOffset.toFixed(3)}s`);
            }}
            onPointerMove={(e) => {
              const st = dragRef.current;
              if (!st || st.cueIdx !== cueIdx || !onUpdateCues) return;
              e.stopPropagation();
              const delta = (e.clientX - st.startX) / Math.max(12, pxPerSec);
              const maxOff = Math.max(0, Math.min(30, durationSec - 0.001));
              const nextOffset = Number(Math.max(0, Math.min(maxOff, st.origOffset + delta)).toFixed(3));
              if (Math.abs(nextOffset - cue.offsetSec) >= 0.001) {
                const next = cues.map((c, idx) =>
                  idx === cueIdx ? { ...c, offsetSec: nextOffset } : c,
                );
                onUpdateCues(shotId, next);
                onHintChange?.(`音效 ${cue.kind} @ ${nextOffset.toFixed(3)}s`);
              }
            }}
            onPointerUp={(e) => {
              if (!dragRef.current) return;
              e.stopPropagation();
              dragRef.current = null;
              onHintChange?.(null);
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
            }}
            className="absolute bottom-0.5 z-10 w-2.5 h-2.5 -ml-1 rounded-full bg-cyan-300 border border-slate-900 shadow cursor-ew-resize hover:scale-125 transition-transform"
          />
        );
      })}
    </>
  );
}

export function EditorTimelineToolbar(props: {
  zoom: number;
  totalSecFormatted: string;
  trimHint: string | null;
  selectedCount: number;
  srtRippleEnabled: boolean;
  canSplitCurrentShot: boolean;
  hasActiveShot: boolean;
  undoCount: number;
  redoCount: number;
  onToggleSrtRipple?: () => void;
  onSplitCurrentShot?: () => void;
  onDuplicateCurrentShot?: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onFitView: () => void;
  onBatchTransition: (t: NonNullable<Shot["seamTransitionType"]>) => void;
  onClearSelection: () => void;
}) {
  return (
    <div className="h-8 px-2 sm:px-3 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)] shrink-0 overflow-x-auto">
      <div className="flex items-center gap-2 min-w-0 shrink-0 md:shrink">
        <span className="hidden md:inline truncate">
          四轨时间轴 · JKL穿梭 · ,/.逐帧 · Alt滑移/滚切
        </span>
        {props.selectedCount > 0 && (
          <div data-testid="timeline-multiselect-bar" className="flex items-center gap-1 shrink-0">
            <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-medium">
              已选 {props.selectedCount} 镜
            </span>
            <button type="button" data-testid="btn-batch-dissolve" onClick={() => props.onBatchTransition("dissolve")} className="h-5 px-1.5 rounded bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-primary)] cursor-pointer">
              批量叠化
            </button>
            <button type="button" data-testid="btn-batch-cut" onClick={() => props.onBatchTransition("cut")} className="h-5 px-1.5 rounded bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[10px] text-[var(--text-primary)] cursor-pointer">
              批量直切
            </button>
            <button type="button" onClick={props.onClearSelection} className="text-[10px] underline cursor-pointer">
              清除
            </button>
          </div>
        )}
        {props.trimHint && (
          <span
            data-testid="timeline-trim-hint"
            className="px-1.5 py-0.5 rounded bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] text-[10px] font-medium tabular-nums shrink-0"
          >
            {props.trimHint}
          </span>
        )}
      </div>
      <div className="flex items-center gap-1 sm:gap-1.5 shrink-0 whitespace-nowrap">
        {props.onToggleSrtRipple && (
          <button
            type="button"
            data-testid="btn-toggle-srt-ripple"
            aria-pressed={props.srtRippleEnabled}
            onClick={props.onToggleSrtRipple}
            title="开启后，裁剪镜头入出点时自动顺延/收缩整集 SRT 字幕时间码"
            className={`aivora-pressable h-6 px-1.5 rounded border inline-flex items-center gap-1 cursor-pointer text-[10px] ${
              props.srtRippleEnabled
                ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--accent-primary-text)] font-medium"
                : "bg-[var(--bg-inset)] border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)]"
            }`}
          >
            <Link2 className="w-3 h-3" />
            <span className="hidden sm:inline">字幕涟漪</span>
          </button>
        )}
        {props.onSplitCurrentShot && (
          <button type="button" data-testid="btn-timeline-split" disabled={!props.canSplitCurrentShot} onClick={props.onSplitCurrentShot} title="在播放头位置将当前镜头无损拆分为前后两镜 (快捷键 S)" className="aivora-pressable h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] disabled:opacity-40 text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed">
            <Scissors className="w-3 h-3 text-amber-400" />
            <span className="text-[10px]">拆镜</span>
          </button>
        )}
        {props.onDuplicateCurrentShot && (
          <button type="button" data-testid="btn-timeline-duplicate" disabled={!props.hasActiveShot} onClick={props.onDuplicateCurrentShot} title="复制当前镜头并插入到下一位" className="aivora-pressable h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] disabled:opacity-40 text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed">
            <Copy className="w-3 h-3 text-sky-400" />
            <span className="text-[10px]">复制</span>
          </button>
        )}
        <span className="w-px h-3.5 bg-[var(--border-subtle)] mx-0.5" />
        <button type="button" data-testid="btn-editor-undo" disabled={props.undoCount === 0} onClick={props.onUndo} title="撤销上一步剪辑操作 (Ctrl+Z)" className="aivora-pressable h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] disabled:opacity-40 text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed">
          <Undo2 className="w-3 h-3" />
          <span className="hidden sm:inline text-[10px]">撤销</span>
        </button>
        <button type="button" data-testid="btn-editor-redo" disabled={props.redoCount === 0} onClick={props.onRedo} title="重做剪辑操作 (Ctrl+Y)" className="aivora-pressable h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] disabled:opacity-40 text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed">
          <Redo2 className="w-3 h-3" />
          <span className="hidden sm:inline text-[10px]">重做</span>
        </button>
        <span className="w-px h-3.5 bg-[var(--border-subtle)] mx-0.5" />
        <button type="button" data-testid="timeline-zoom-out" onClick={props.onZoomOut} title="缩小时间轴 (Ctrl+滚轮)" className="aivora-pressable h-6 w-6 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center cursor-pointer">
          <ZoomOut className="w-3 h-3" />
        </button>
        <span data-testid="timeline-zoom-label" className="hidden sm:inline w-9 text-center text-[10px] tabular-nums text-[var(--text-secondary)]">
          {Math.round(props.zoom * 100)}%
        </span>
        <button type="button" data-testid="timeline-zoom-in" onClick={props.onZoomIn} title="放大时间轴 (Ctrl+滚轮)" className="aivora-pressable h-6 w-6 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] flex items-center justify-center cursor-pointer">
          <ZoomIn className="w-3 h-3" />
        </button>
        <button type="button" data-testid="timeline-zoom-fit" onClick={props.onFitView} title="自动适配全集视野" className="aivora-pressable h-6 px-1.5 rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] text-[10px] text-[var(--text-secondary)] inline-flex items-center gap-0.5 cursor-pointer">
          <Maximize2 className="w-2.5 h-2.5" />
          <span>适配</span>
        </button>
        <span className="tabular-nums pl-1.5 border-l border-[var(--border-subtle)]">
          <span className="hidden sm:inline">总时长：</span>
          {props.totalSecFormatted}
        </span>
      </div>
    </div>
  );
}
