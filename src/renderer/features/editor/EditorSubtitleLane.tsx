import { useRef } from "react";
import { Subtitles } from "lucide-react";
import type { Shot, ShotTimedCue } from "@shared/types/domain";
import { computeSubtitleCueDragPatch, type SegmentLayout } from "./timeline-math";
import type { TimelineSegment } from "./useTimelinePlayback";

type SubDragState = {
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

/**
 * Interactive Editor Timeline Subtitle Lane:
 * - Positions timed subtitle bars (`dialogueCues`) proportionally inside each shot so creators can
 *   visually match subtitle onset directly to the audio waveform peaks above.
 * - Supports 0.1s-snapped left/right edge dragging with Ctrl+Z undo via `onUpdateShotSubtitleCues`.
 */
export function EditorSubtitleLane(props: {
  segments: TimelineSegment[];
  layouts: SegmentLayout[];
  pxPerSec: number;
  onUpdateShotSubtitleCues?: (shotId: string, dialogueCues: ShotTimedCue[]) => void;
  onDragHintChange?: (label: string | null) => void;
}) {
  const { segments, layouts, pxPerSec, onUpdateShotSubtitleCues, onDragHintChange } = props;
  const dragRef = useRef<SubDragState | null>(null);

  function startSubDrag(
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

  function moveSubDrag(e: React.PointerEvent<HTMLDivElement>) {
    const st = dragRef.current;
    if (!st || !onUpdateShotSubtitleCues) return;
    e.stopPropagation();
    const deltaSec = (e.clientX - st.startX) / Math.max(12, pxPerSec);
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

  return (
    <div className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-2 h-7">
      <span className="text-[11px] text-[var(--text-secondary)] flex items-center gap-1">
        <Subtitles className="w-3 h-3 text-[var(--accent-amber-text)]" /> 字幕
      </span>
      <div className="flex items-center gap-1 h-full">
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
              style={{ width: `${widthPx}px` }}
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
                      ? "bg-amber-500/15 border border-dashed border-amber-400 text-amber-200"
                      : validCues.length > 0
                        ? "bg-amber-500/22 border border-amber-400/80 text-[var(--track-subtitle-text)]"
                        : "bg-[var(--track-subtitle-bg)] border border-[var(--accent-amber-border)] text-[var(--track-subtitle-text)]"
                  }`}
                >
                  {onUpdateShotSubtitleCues && (
                    <div
                      role="slider"
                      aria-label={`拖动调整 ${shot.title} 字幕开始时间`}
                      aria-valuenow={cueStart}
                      data-testid={`subtitle-handle-left-${idx}`}
                      title="左缘拖动调整字幕出现时间（0.1s 吸附）"
                      onPointerDown={(e) => startSubDrag(e, seg, "left", cueStart, cueEnd, validCues)}
                      onPointerMove={moveSubDrag}
                      onPointerUp={endSubDrag}
                      onPointerCancel={endSubDrag}
                      className="absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize z-10 hover:bg-amber-300/80 group-hover:bg-amber-300/25 transition-colors"
                    />
                  )}
                  <span className="block truncate min-w-0">{label}</span>
                  {needsReview && (
                    <span
                      data-testid={`subtitle-review-badge-${idx}`}
                      className="px-1 rounded bg-amber-400/25 text-amber-200 text-[9px] font-semibold shrink-0"
                    >
                      待核对
                    </span>
                  )}
                  {onUpdateShotSubtitleCues && (
                    <div
                      role="slider"
                      aria-label={`拖动调整 ${shot.title} 字幕结束时间`}
                      aria-valuenow={cueEnd}
                      data-testid={`subtitle-handle-right-${idx}`}
                      title="右缘拖动调整字幕结束时间（0.1s 吸附）"
                      onPointerDown={(e) => startSubDrag(e, seg, "right", cueStart, cueEnd, validCues)}
                      onPointerMove={moveSubDrag}
                      onPointerUp={endSubDrag}
                      onPointerCancel={endSubDrag}
                      className="absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize z-10 hover:bg-amber-300/80 group-hover:bg-amber-300/25 transition-colors"
                    />
                  )}
                </div>
              ) : (
                <div className="h-full px-2 flex items-center text-[10px] text-[var(--text-muted)]">
                  <span className="block truncate">无字幕</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
