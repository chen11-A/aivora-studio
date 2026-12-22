import type { TimelineSegment } from "./useTimelinePlayback";

export const BASE_PX_PER_SEC = 48;
export const LABEL_OFFSET_PX = 72;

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
  const layouts = segments.map((seg) => ({
    startX: seg.startSec * pxPerSec,
    width: seg.durationSec * pxPerSec,
    startSec: seg.startSec,
    endSec: seg.endSec,
    durationSec: seg.durationSec,
  }));
  return { layouts, trackTotalWidth: (segments.at(-1)?.endSec ?? 0) * pxPerSec, pxPerSec };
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
    if (localX < seg.startX + seg.width) hi = mid;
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
    const transition = cur.outgoingTransition;
    if (!transition) continue;
    if (transition.type === "dissolve") {
      if (playheadSec >= next.startSec && playheadSec < cur.endSec) return {
        type: "dissolve", blendOpacity: (playheadSec - next.startSec) / transition.durationSec,
        outgoingShotId: cur.shot.id, incomingShotId: next.shot.id,
      };
    } else {
      const half = transition.durationSec / 2;
      const dist = Math.abs(playheadSec - cur.endSec);
      if (dist <= half) return { type: "dip_to_black", blackOpacity: Math.max(0, 1 - dist / half) };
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

/** Formats seconds into frame-accurate `MM:SS:FF` SMPTE timecode (default 30fps). */
export function formatSmpteTimecode(sec: number, fps = 30): string {
  const safeFps = Math.max(1, Math.round(fps));
  const totalFrames = Math.max(0, Math.round(sec * safeFps));
  const ff = totalFrames % safeFps;
  const totalSeconds = Math.floor(totalFrames / safeFps);
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60);
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}:${String(ff).padStart(2, "0")}`;
}

/**
 * Slip Trim: shifts `[trimInSec, trimOutSec]` together inside `sourceMediaDurationSec`
 * without changing the clip's timeline duration (`trimOutSec - trimInSec` stays invariant).
 */
export function computeSlipTrimPatch(
  seg: TimelineSegment,
  deltaTimelineSec: number,
  sourceMediaDurationSec?: number | null,
): { trimInSec: number; trimOutSec: number } {
  const rate = Math.max(0.5, Math.min(2, seg.playbackRate || 1));
  const span = Math.max(0.5, Number((seg.trimOutSec - seg.trimInSec).toFixed(2)));
  const maxOut = Math.max(
    seg.trimOutSec,
    seg.shot.durationSec,
    sourceMediaDurationSec && Number.isFinite(sourceMediaDurationSec) ? sourceMediaDurationSec : 0,
  );
  const maxIn = Math.max(0, Number((maxOut - span).toFixed(2)));
  const rawIn = seg.trimInSec + deltaTimelineSec * rate;
  const snappedIn = Number((Math.round(Math.max(0, Math.min(maxIn, rawIn)) * 10) / 10).toFixed(1));
  const clampedIn = Math.max(0, Math.min(maxIn, snappedIn));
  return {
    trimInSec: clampedIn,
    trimOutSec: Number((clampedIn + span).toFixed(2)),
  };
}

/**
 * Roll Trim: moves the shared cut point between `leftSeg` (trimOut) and `rightSeg` (trimIn)
 * by the same timeline delta `deltaTimelineSec` so combined timeline duration stays constant.
 */
export function computeRollTrimPatch(
  leftSeg: TimelineSegment,
  rightSeg: TimelineSegment,
  deltaTimelineSec: number,
  leftSourceMediaDurationSec?: number | null,
): {
  left: { trimInSec: number; trimOutSec: number };
  right: { trimInSec: number; trimOutSec: number };
  appliedTimelineDeltaSec: number;
} {
  const leftRate = Math.max(0.5, Math.min(2, leftSeg.playbackRate || 1));
  const rightRate = Math.max(0.5, Math.min(2, rightSeg.playbackRate || 1));
  const leftMinSpan = Math.max(0.5, Number((0.5 * leftRate).toFixed(2)));
  const rightMinSpan = Math.max(0.5, Number((0.5 * rightRate).toFixed(2)));

  const leftMaxSourceOut = Math.max(
    leftSeg.trimOutSec,
    leftSeg.shot.durationSec,
    leftSourceMediaDurationSec && Number.isFinite(leftSourceMediaDurationSec)
      ? leftSourceMediaDurationSec
      : 0,
  );

  // Bounds in timeline seconds for deltaTimelineSec:
  // 1) leftSeg cannot shrink below 0.5s timeline duration, nor expand past leftMaxSourceOut
  const minDeltaFromLeft = -Math.max(0, (leftSeg.trimOutSec - leftSeg.trimInSec - leftMinSpan) / leftRate);
  const maxDeltaFromLeft = Math.max(0, (leftMaxSourceOut - leftSeg.trimOutSec) / leftRate);
  // 2) rightSeg cannot move trimIn below 0, nor shrink below 0.5s timeline duration
  const minDeltaFromRight = -Math.max(0, rightSeg.trimInSec / rightRate);
  const maxDeltaFromRight = Math.max(0, (rightSeg.trimOutSec - rightSeg.trimInSec - rightMinSpan) / rightRate);

  const lower = Math.max(minDeltaFromLeft, minDeltaFromRight);
  const upper = Math.min(maxDeltaFromLeft, maxDeltaFromRight);
  const snappedDelta = Number(
    (Math.round(Math.max(lower, Math.min(upper, deltaTimelineSec)) * 10) / 10).toFixed(1),
  );
  const clampedDelta = Math.max(lower, Math.min(upper, snappedDelta));

  const nextLeftOut = Number((leftSeg.trimOutSec + clampedDelta * leftRate).toFixed(2));
  const nextRightIn = Number((rightSeg.trimInSec + clampedDelta * rightRate).toFixed(2));

  return {
    left: { trimInSec: leftSeg.trimInSec, trimOutSec: nextLeftOut },
    right: { trimInSec: Math.max(0, nextRightIn), trimOutSec: rightSeg.trimOutSec },
    appliedTimelineDeltaSec: clampedDelta,
  };
}

/**
 * Computes new zoom `[0.25, 3.0]` and scrollLeft so the exact time under the mouse cursor
 * remains anchored at the cursor's screen position during `Ctrl/Cmd + Wheel` zoom.
 */
export function computeCursorCenteredZoom(params: {
  currentZoom: number;
  deltaZoom: number;
  cursorClientX: number;
  containerLeftX: number;
  currentScrollLeft: number;
}): { nextZoom: number; nextScrollLeft: number } {
  const prevZoom = Math.max(0.25, Math.min(3, params.currentZoom));
  const nextZoom = Number(Math.max(0.25, Math.min(3, prevZoom + params.deltaZoom)).toFixed(2));
  if (Math.abs(nextZoom - prevZoom) < 1e-4) {
    return { nextZoom: prevZoom, nextScrollLeft: params.currentScrollLeft };
  }
  const cursorOffsetInViewport = Math.max(0, params.cursorClientX - params.containerLeftX);
  const timelinePixelAtCursor = Math.max(
    0,
    params.currentScrollLeft + cursorOffsetInViewport - LABEL_OFFSET_PX,
  );
  const timeAtCursorSec = timelinePixelAtCursor / (BASE_PX_PER_SEC * prevZoom);
  const newTimelinePixel = timeAtCursorSec * (BASE_PX_PER_SEC * nextZoom);
  const nextScrollLeft = Math.max(
    0,
    Math.round(newTimelinePixel + LABEL_OFFSET_PX - cursorOffsetInViewport),
  );
  return { nextZoom, nextScrollLeft };
}
