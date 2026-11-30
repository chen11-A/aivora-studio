import type { TimelineSegment } from "./useTimelinePlayback";

export const BASE_PX_PER_SEC = 48;
export const LABEL_OFFSET_PX = 72;
export const SEGMENT_GAP_PX = 4;

export type SegmentLayout = {
  startX: number;
  width: number;
  startSec: number;
  endSec: number;
  durationSec: number;
};

export type LiveTransitionState =
  | { type: "none" }
  | { type: "dip_to_black"; blackOpacity: number }
  | { type: "dissolve"; blendOpacity: number; outgoingShotId: string; incomingShotId: string };

export function computeSegmentLayouts(
  segments: ReadonlyArray<TimelineSegment>,
  zoom = 1,
): { layouts: SegmentLayout[]; trackTotalWidth: number; pxPerSec: number } {
  const clampedZoom = Math.max(0.25, Math.min(3, zoom));
  const pxPerSec = BASE_PX_PER_SEC * clampedZoom;
  const minClipWidth = Math.max(48, Math.round(96 * clampedZoom));
  let cursorX = 0;
  const layouts: SegmentLayout[] = segments.map((seg, idx) => {
    const width = Math.max(minClipWidth, Math.round(seg.durationSec * pxPerSec));
    const startX = cursorX;
    cursorX += width + (idx < segments.length - 1 ? SEGMENT_GAP_PX : 0);
    return {
      startX,
      width,
      startSec: seg.startSec,
      endSec: seg.endSec,
      durationSec: seg.durationSec,
    };
  });
  return { layouts, trackTotalWidth: cursorX, pxPerSec };
}

export function computePlayheadX(layouts: ReadonlyArray<SegmentLayout>, playheadSec: number): number {
  if (layouts.length === 0) return 0;
  let lo = 0;
  let hi = layouts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (playheadSec < layouts[mid]!.endSec) hi = mid;
    else lo = mid + 1;
  }
  const seg = layouts[lo]!;
  if (playheadSec >= seg.endSec) return seg.startX + seg.width;
  if (playheadSec <= seg.startSec) return seg.startX;
  const frac = (playheadSec - seg.startSec) / Math.max(0.1, seg.durationSec);
  return seg.startX + frac * seg.width;
}

export function locateTimeAtX(
  layouts: ReadonlyArray<SegmentLayout>,
  localX: number,
  totalSec: number,
): number {
  if (layouts.length === 0) return 0;
  let lo = 0;
  let hi = layouts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const seg = layouts[mid]!;
    if (localX <= seg.startX + seg.width + SEGMENT_GAP_PX / 2) hi = mid;
    else lo = mid + 1;
  }
  const seg = layouts[lo]!;
  if (lo === layouts.length - 1 && localX >= seg.startX + seg.width) return totalSec;
  const frac = Math.max(0, Math.min(1, (localX - seg.startX) / Math.max(1, seg.width)));
  return Number((seg.startSec + frac * seg.durationSec).toFixed(2));
}

/**
 * Computes real-time WYSIWYG transition overlay opacity (dip-to-black or dissolve)
 * as the Editor playhead approaches or crosses a shot seam.
 */
export function computeLiveTransitionState(
  segments: ReadonlyArray<TimelineSegment>,
  playheadSec: number,
): LiveTransitionState {
  for (let i = 0; i < segments.length - 1; i += 1) {
    const cur = segments[i]!;
    const next = segments[i + 1]!;
    const kind = cur.shot.seamTransitionType ?? "cut";
    if (kind !== "dip_to_black" && kind !== "dissolve") continue;
    const half = Math.max(0.15, Math.min(0.4, (cur.shot.seamTransitionSec ?? 0.4) / 2));
    const seam = cur.endSec;
    const dist = Math.abs(playheadSec - seam);
    if (dist <= half) {
      if (kind === "dip_to_black") {
        const blackOpacity = Number(Math.max(0, Math.min(1, 1 - dist / half)).toFixed(3));
        return { type: "dip_to_black", blackOpacity };
      }
      const progress = Math.max(0, Math.min(1, (playheadSec - (seam - half)) / (half * 2)));
      return {
        type: "dissolve",
        blendOpacity: Number(progress.toFixed(3)),
        outgoingShotId: cur.shot.id,
        incomingShotId: next.shot.id,
      };
    }
  }
  return { type: "none" };
}

/**
 * Computes clamped, 0.1s-snapped `trimInSec` / `trimOutSec` patch during mouse edge drag on timeline.
 * - Converts timeline-pixel `deltaSec` into source seconds using `seg.playbackRate`.
 * - Preserves `seg.trimOutSec` upper bound on split Part B clips (where `trimOutSec > durationSec`).
 * - Enforces `minSourceSpan = max(0.5, 0.5 * playbackRate)` so post-playback duration is always `>= 0.5s`.
 */
export function computeTrimDragPatch(
  seg: TimelineSegment,
  edge: "left" | "right",
  deltaSec: number,
  sourceMediaDurationSec?: number | null,
): { trimInSec: number; trimOutSec: number } {
  const rate = Math.max(0.5, Math.min(2, seg.playbackRate || 1));
  const minSourceSpan = Math.max(0.5, Number((0.5 * rate).toFixed(2)));
  const maxOut = Math.max(
    minSourceSpan,
    seg.trimOutSec,
    seg.shot.durationSec,
    sourceMediaDurationSec && Number.isFinite(sourceMediaDurationSec) ? sourceMediaDurationSec : 0,
  );
  const sourceDelta = deltaSec * rate;
  const snap = (v: number) => Number((Math.round(v * 10) / 10).toFixed(1));
  if (edge === "left") {
    const maxIn = Math.max(0, seg.trimOutSec - minSourceSpan);
    const nextIn = snap(Math.max(0, Math.min(maxIn, seg.trimInSec + sourceDelta)));
    return { trimInSec: Math.min(nextIn, maxIn), trimOutSec: seg.trimOutSec };
  }
  const minOut = seg.trimInSec + minSourceSpan;
  const nextOut = snap(Math.max(minOut, Math.min(maxOut, seg.trimOutSec + sourceDelta)));
  return { trimInSec: seg.trimInSec, trimOutSec: Math.max(minOut, nextOut) };
}

/**
 * Computes clamped, 0.1s-snapped `[startSec, endSec]` patch when dragging a subtitle cue's
 * left or right handle directly on the Editor timeline subtitle lane.
 */
export function computeSubtitleCueDragPatch(
  origStartSec: number,
  origEndSec: number,
  shotDurationSec: number,
  edge: "left" | "right",
  deltaSec: number,
): { startSec: number; endSec: number } {
  const maxDur = Math.max(0.2, shotDurationSec);
  const minCueDur = Math.min(0.2, maxDur);
  const snap = (v: number) => Number((Math.round(v * 10) / 10).toFixed(1));
  if (edge === "left") {
    const maxStart = Math.max(0, origEndSec - minCueDur);
    const nextStart = snap(Math.max(0, Math.min(maxStart, origStartSec + deltaSec)));
    return { startSec: Math.min(nextStart, maxStart), endSec: Math.min(maxDur, origEndSec) };
  }
  const minEnd = Math.min(maxDur, origStartSec + minCueDur);
  const nextEnd = snap(Math.max(minEnd, Math.min(maxDur, origEndSec + deltaSec)));
  return { startSec: Math.max(0, origStartSec), endSec: Math.max(minEnd, nextEnd) };
}

