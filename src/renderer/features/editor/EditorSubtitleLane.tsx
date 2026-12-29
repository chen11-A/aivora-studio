import { useRef } from "react";
import { Subtitles } from "lucide-react";
import type { EpisodeSubtitleCue, Shot, ShotTimedCue } from "@shared/types/domain";
import { computePlayheadX, computeSubtitleCueDragPatch, type SegmentLayout } from "./timeline-math";
import type { TimelineSegment } from "./useTimelinePlayback";

type ShotSubDragState = {
  mode: "shot";
  shot: Shot;
  shotDurationSec: number;
  edge: "left" | "right";
  startX: number;
  origStart: number;
  origEnd: number;
  origCues: ShotTimedCue[];
  lastStart: number;
  lastEnd: number;
};

type EpisodeSubDragState = {
  mode: "episode";
  cueIndex: number;
  episodeTotalSec: number;
  edge: "left" | "right";
  startX: number;
  origStart: number;
  origEnd: number;
  origAll: EpisodeSubtitleCue[];
  lastStart: number;
  lastEnd: number;
};

function rescaleCuesToBounds(
  origCues: ReadonlyArray<ShotTimedCue>,
  fallbackText: string,
  origStart: number,
  origEnd: number,
  nextStart: number,
  nextEnd: number,
): ShotTimedCue[] {
  if (origCues.length <= 1) {
    const text = (origCues[0]?.text ?? fallbackText).trim();
    return text ? [{ startSec: nextStart, endSec: nextEnd, text }] : [];
  }
  const origSpan = Math.max(0.1, origEnd - origStart);
  const nextSpan = Math.max(0.2, nextEnd - nextStart);
  return origCues.map((c, idx) => {
    const relA = (c.startSec - origStart) / origSpan;
    const relB = (c.endSec - origStart) / origSpan;
    const s = idx === 0 ? nextStart : Number((nextStart + relA * nextSpan).toFixed(2));
    const e =
      idx === origCues.length - 1
        ? nextEnd
        : Number(Math.max(s + 0.05, nextStart + relB * nextSpan).toFixed(2));
    return { startSec: s, endSec: e, text: c.text };
  });
}

function subtitleKeys(
  start: number, end: number, duration: number, edge: "left" | "right",
  update: (start: number, end: number) => void,
) {
  return {
    tabIndex: 0,
    "aria-valuemin": edge === "left" ? 0 : Math.min(duration, start + 0.2),
    "aria-valuemax": edge === "left" ? Math.max(0, end - 0.2) : duration,
    onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
      if (e.defaultPrevented || e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      const delta = new Map([
        ["ArrowLeft", -0.1], ["ArrowDown", -0.1], ["ArrowRight", 0.1], ["ArrowUp", 0.1],
        ["Home", -duration], ["End", duration],
      ]).get(e.key);
      if (delta == null) return;
      e.preventDefault();
      e.stopPropagation();
      const next = computeSubtitleCueDragPatch(start, end, duration, edge, delta);
      if (next.startSec !== start || next.endSec !== end) update(next.startSec, next.endSec);
    },
  };
}

/**
 * Interactive Editor Timeline Subtitle Lane:
 * - In Episode SRT mode (`episodeSubtitleCues.length > 0`): renders a continuous full-episode lane
 *   bridging seamlessly across shot cuts with 0.1s-snapped edge dragging and Ctrl+Z undo.
 * - In Per-Shot mode: positions timed `dialogueCues` proportionally under speech waveforms.
 */
export function EditorSubtitleLane(props: {
  segments: TimelineSegment[];
  layouts: SegmentLayout[];
  pxPerSec: number;
  episodeSubtitleCues?: EpisodeSubtitleCue[];
  onUpdateShotSubtitleCues?: (shotId: string, dialogueCues: ShotTimedCue[]) => void;
  onUpdateEpisodeSubtitleCues?: (cues: EpisodeSubtitleCue[]) => void;
  onDragHintChange?: (label: string | null) => void;
}) {
  const {
    segments,
    layouts,
    pxPerSec,
    episodeSubtitleCues = [],
    onUpdateShotSubtitleCues,
    onUpdateEpisodeSubtitleCues,
    onDragHintChange,
  } = props;
  const dragRef = useRef<ShotSubDragState | EpisodeSubDragState | null>(null);

  const validEpCues = episodeSubtitleCues.filter(
    (c) => c.text.trim().length > 0 && c.endSec > c.startSec + 0.02,
  );
  const episodeTotalSec = segments.length > 0 ? segments[segments.length - 1]!.endSec : 0;

  function startShotSubDrag(
    e: React.PointerEvent<HTMLDivElement>,
    seg: TimelineSegment,
    edge: "left" | "right",
    origStart: number,
    origEnd: number,
    origCues: ShotTimedCue[],
  ) {
    if (!onUpdateShotSubtitleCues) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      mode: "shot",
      shot: seg.shot,
      shotDurationSec: seg.durationSec,
      edge,
      startX: e.clientX,
      origStart,
      origEnd,
      origCues,
      lastStart: origStart,
      lastEnd: origEnd,
    };
    onDragHintChange?.(`字幕 ${origStart.toFixed(1)}s~${origEnd.toFixed(1)}s`);
  }

  function startEpSubDrag(
    e: React.PointerEvent<HTMLDivElement>,
    cueIndex: number,
    edge: "left" | "right",
  ) {
    if (!onUpdateEpisodeSubtitleCues) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const cue = validEpCues[cueIndex];
    if (!cue) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      mode: "episode",
      cueIndex,
      episodeTotalSec: Math.max(episodeTotalSec, cue.endSec),
      edge,
      startX: e.clientX,
      origStart: cue.startSec,
      origEnd: cue.endSec,
      origAll: validEpCues.map((c) => ({ ...c })),
      lastStart: cue.startSec,
      lastEnd: cue.endSec,
    };
    onDragHintChange?.(`整集字幕 ${cue.startSec.toFixed(1)}s~${cue.endSec.toFixed(1)}s`);
  }

  function moveSubDrag(e: React.PointerEvent<HTMLDivElement>) {
    const st = dragRef.current;
    if (!st) return;
    e.stopPropagation();
    const deltaSec = (e.clientX - st.startX) / Math.max(12, pxPerSec);
    if (st.mode === "episode") {
      if (!onUpdateEpisodeSubtitleCues) return;
      const next = computeSubtitleCueDragPatch(
        st.origStart,
        st.origEnd,
        st.episodeTotalSec,
        st.edge,
        deltaSec,
      );
      if (next.startSec !== st.lastStart || next.endSec !== st.lastEnd) {
        st.lastStart = next.startSec;
        st.lastEnd = next.endSec;
        const updated = st.origAll.map((c, idx) =>
          idx === st.cueIndex ? { ...c, startSec: next.startSec, endSec: next.endSec } : c,
        );
        onUpdateEpisodeSubtitleCues(updated);
        onDragHintChange?.(`整集字幕 ${next.startSec.toFixed(1)}s~${next.endSec.toFixed(1)}s`);
      }
      return;
    }
    if (!onUpdateShotSubtitleCues) return;
    const next = computeSubtitleCueDragPatch(
      st.origStart,
      st.origEnd,
      st.shotDurationSec,
      st.edge,
      deltaSec,
    );
    if (next.startSec !== st.lastStart || next.endSec !== st.lastEnd) {
      st.lastStart = next.startSec;
      st.lastEnd = next.endSec;
      const cues = rescaleCuesToBounds(
        st.origCues,
        st.shot.subtitle || st.shot.dialogue,
        st.origStart,
        st.origEnd,
        next.startSec,
        next.endSec,
      );
      onUpdateShotSubtitleCues(st.shot.id, cues);
      onDragHintChange?.(`字幕 ${next.startSec.toFixed(1)}s~${next.endSec.toFixed(1)}s`);
    }
  }

  function endSubDrag(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragRef.current) return;
    e.stopPropagation();
    dragRef.current = null;
    onDragHintChange?.(null);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }

  if (validEpCues.length > 0 && layouts.length > 0) {
    const trackWidthPx = Math.max(120, layouts[layouts.length - 1]!.startX + layouts[layouts.length - 1]!.width);
    return (
      <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 h-7 sticky bottom-0 z-10 bg-[var(--bg-surface)]">
        <span
          className="text-[11px] text-[var(--track-srt-text)] flex items-center gap-1 font-medium"
          title="整集连续 SRT 字幕轨（跨镜不断开、不重播）"
        >
          <Subtitles className="w-3 h-3 shrink-0 text-[var(--track-srt-border)]" /> SRT轨
        </span>
        <div
          data-testid="episode-subtitle-track"
          style={{ width: `${trackWidthPx}px` }}
          className="relative h-full rounded-md bg-[var(--bg-inset)]/60 border border-[var(--track-srt-border)]/45 overflow-hidden shrink-0"
        >
          {validEpCues.map((cue, idx) => {
            const leftPx = computePlayheadX(layouts, cue.startSec);
            const rightPx = computePlayheadX(layouts, cue.endSec);
            const widthPx = Math.max(24, rightPx - leftPx);
            const overlaps = segments.filter(
              (seg) => Math.min(seg.endSec, cue.endSec) - Math.max(seg.startSec, cue.startSec) >= 0.05,
            );
            const isCrossShot = overlaps.length >= 2;
            return (
              <div
                key={cue.id}
                data-testid={`episode-subtitle-bar-${idx}`}
                title={`${cue.text} (${cue.startSec.toFixed(1)}s~${cue.endSec.toFixed(1)}s${isCrossShot ? " · 跨镜连续" : ""}，拖动左右缘可调整起止)`}
                style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                className={`group absolute inset-y-0 px-2 rounded-md flex items-center justify-between gap-1 overflow-hidden text-[10px] font-medium ${
                  isCrossShot
                    ? "bg-[var(--track-srt-bg)] border border-[var(--track-srt-border)] text-[var(--track-srt-text)]"
                    : "bg-[var(--track-subtitle-bg)] border border-[var(--accent-amber-border)] text-[var(--track-subtitle-text)]"
                }`}
              >
                {onUpdateEpisodeSubtitleCues && (
                  <div
                    role="slider"
                    aria-label={`拖动调整整集字幕 ${idx + 1} 开始时间`}
                    aria-valuenow={cue.startSec}
                    {...subtitleKeys(cue.startSec, cue.endSec, Math.max(episodeTotalSec, cue.endSec), "left",
                      (startSec, endSec) => onUpdateEpisodeSubtitleCues(
                        validEpCues.map((c, i) => i === idx ? { ...c, startSec, endSec } : c),
                      ),
                    )}
                    data-testid={`episode-subtitle-handle-left-${idx}`}
                    title="左缘拖动调整出现时间（方向键微调 0.1s）"
                    onPointerDown={(e) => startEpSubDrag(e, idx, "left")}
                    onPointerMove={moveSubDrag}
                    onPointerUp={endSubDrag}
                    onPointerCancel={endSubDrag}
                    className="absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize z-10 focus-visible:bg-white/80 hover:bg-sky-400/70 group-hover:bg-sky-400/20 transition-colors"
                  />
                )}
                <span className="block truncate min-w-0">{cue.text}</span>
                {isCrossShot && (
                  <span
                    data-testid={`episode-subtitle-cross-badge-${idx}`}
                    className="px-1 rounded bg-[var(--track-srt-badge-bg)] text-[var(--track-srt-text)] text-[9px] font-semibold shrink-0"
                  >
                    跨镜
                  </span>
                )}
                {onUpdateEpisodeSubtitleCues && (
                  <div
                    role="slider"
                    aria-label={`拖动调整整集字幕 ${idx + 1} 结束时间`}
                    aria-valuenow={cue.endSec}
                    {...subtitleKeys(cue.startSec, cue.endSec, Math.max(episodeTotalSec, cue.endSec), "right",
                      (startSec, endSec) => onUpdateEpisodeSubtitleCues(
                        validEpCues.map((c, i) => i === idx ? { ...c, startSec, endSec } : c),
                      ),
                    )}
                    data-testid={`episode-subtitle-handle-right-${idx}`}
                    title="右缘拖动调整结束时间（方向键微调 0.1s）"
                    onPointerDown={(e) => startEpSubDrag(e, idx, "right")}
                    onPointerMove={moveSubDrag}
                    onPointerUp={endSubDrag}
                    onPointerCancel={endSubDrag}
                    className="absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize z-10 focus-visible:bg-white/80 hover:bg-sky-400/70 group-hover:bg-sky-400/20 transition-colors"
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 h-7 sticky bottom-0 z-10 bg-[var(--bg-surface)]">
      <span className="text-[11px] text-[var(--text-secondary)] flex items-center gap-1">
        <Subtitles className="w-3 h-3 text-[var(--accent-amber-text)]" /> 字幕
      </span>
      <div className="relative h-full">
        {segments.map((seg, idx) => {
          const { shot } = seg;
          const widthPx = layouts[idx]!.width;
          const validCues = (shot.dialogueCues ?? []).filter(
            (c) => c.text.trim().length > 0 && c.endSec > c.startSec + 0.02,
          );
          const hasText = Boolean(shot.subtitle.trim() || validCues.length > 0);
          const needsReview =
            shot.subtitleAlignmentStatus === "needs_review" &&
            Boolean(shot.subtitle.trim() || shot.dialogue.trim());
          const cueStart =
            validCues.length > 0 ? Math.max(0, Math.min(seg.durationSec, validCues[0]!.startSec)) : 0;
          const cueEnd =
            validCues.length > 0
              ? Math.max(cueStart + 0.1, Math.min(seg.durationSec, validCues[validCues.length - 1]!.endSec))
              : seg.durationSec;
          const leftPct = hasText ? Math.max(0, Math.min(92, (cueStart / Math.max(0.2, seg.durationSec)) * 100)) : 0;
          const widthPct = hasText
            ? Math.max(8, Math.min(100 - leftPct, ((cueEnd - cueStart) / Math.max(0.2, seg.durationSec)) * 100))
            : 100;
          const label = shot.subtitle.trim() || validCues.map((c) => c.text).join(" ") || "无字幕";
          const timedTag = validCues.length > 0 ? ` (${cueStart.toFixed(1)}s~${cueEnd.toFixed(1)}s)` : "";

          return (
            <div
              key={shot.id}
              data-testid={`timeline-subtitle-clip-${idx}`}
              style={{ position: "absolute", left: layouts[idx]!.startX, width: `${widthPx}px` }}
              className="relative h-full rounded-md bg-[var(--bg-inset)]/60 border border-[var(--border-subtle)]/60 overflow-hidden shrink-0"
            >
              {hasText ? (
                <div
                  data-testid={`timeline-subtitle-bar-${idx}`}
                  title={
                    needsReview
                      ? `${label}${timedTag}（拆镜估算字幕·待核对，可拖动左右缘调整起止）`
                      : `${label}${timedTag}（拖动左右缘可精确对齐配音波形）`
                  }
                  style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                  className={`group absolute inset-y-0 px-2 rounded-md flex items-center justify-between gap-1 overflow-hidden text-[10px] ${
                    needsReview
                      ? "bg-[var(--accent-amber-soft)] border border-dashed border-[var(--accent-amber)] text-[var(--accent-amber-ink)] font-medium"
                      : validCues.length > 0
                        ? "bg-[var(--track-subtitle-bg)] border border-[var(--accent-amber)] text-[var(--track-subtitle-text)]"
                        : "bg-[var(--track-subtitle-bg)] border border-[var(--accent-amber-border)] text-[var(--track-subtitle-text)]"
                  }`}
                >
                  {onUpdateShotSubtitleCues && (
                    <div
                      role="slider"
                      aria-label={`拖动调整 ${shot.title} 字幕开始时间`}
                      aria-valuenow={cueStart}
                      {...subtitleKeys(cueStart, cueEnd, seg.durationSec, "left",
                        (start, end) => onUpdateShotSubtitleCues(shot.id, rescaleCuesToBounds(
                          validCues, shot.subtitle || shot.dialogue, cueStart, cueEnd, start, end,
                        )),
                      )}
                      data-testid={`subtitle-handle-left-${idx}`}
                      title="左缘拖动调整字幕出现时间（方向键微调 0.1s）"
                      onPointerDown={(e) => startShotSubDrag(e, seg, "left", cueStart, cueEnd, validCues)}
                      onPointerMove={moveSubDrag}
                      onPointerUp={endSubDrag}
                      onPointerCancel={endSubDrag}
                      className="absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize z-10 focus-visible:bg-white/80 hover:bg-amber-400/70 group-hover:bg-amber-400/20 transition-colors"
                    />
                  )}
                  <span className="block truncate min-w-0">{label}</span>
                  {needsReview && (
                    <span
                      data-testid={`subtitle-review-badge-${idx}`}
                      className="px-1 rounded bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] text-[var(--accent-amber-text)] text-[9px] font-semibold shrink-0"
                    >
                      待核对
                    </span>
                  )}
                  {onUpdateShotSubtitleCues && (
                    <div
                      role="slider"
                      aria-label={`拖动调整 ${shot.title} 字幕结束时间`}
                      aria-valuenow={cueEnd}
                      {...subtitleKeys(cueStart, cueEnd, seg.durationSec, "right",
                        (start, end) => onUpdateShotSubtitleCues(shot.id, rescaleCuesToBounds(
                          validCues, shot.subtitle || shot.dialogue, cueStart, cueEnd, start, end,
                        )),
                      )}
                      data-testid={`subtitle-handle-right-${idx}`}
                      title="右缘拖动调整字幕结束时间（方向键微调 0.1s）"
                      onPointerDown={(e) => startShotSubDrag(e, seg, "right", cueStart, cueEnd, validCues)}
                      onPointerMove={moveSubDrag}
                      onPointerUp={endSubDrag}
                      onPointerCancel={endSubDrag}
                      className="absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize z-10 focus-visible:bg-white/80 hover:bg-amber-300/80 group-hover:bg-amber-300/25 transition-colors"
                    />
                  )}
                </div>
              ) : (
                <div className="h-full px-2 flex items-center text-[10px] text-[var(--text-muted)]">
                  无字幕
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
