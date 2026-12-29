import { useEffect, useRef, type RefObject } from "react";
import { computePlayheadX, formatSmpteTimecode, LABEL_OFFSET_PX, type SegmentLayout } from "./timeline-math";

export type ShuttleSpeed = -4 | -2 | -1 | 1 | 2 | 4;

export type PlayheadTickSnapshot = {
  playheadSec: number;
  playing: boolean;
  shuttleSpeed: ShuttleSpeed;
};

type PlayheadListener = (snap: PlayheadTickSnapshot) => void;

/**
 * Lightweight 60fps external pub-sub playhead bus so the timeline playhead bar (`translate3d`)
 * and SMPTE `MM:SS:FF` ruler badge update smoothly on every frame via direct DOM refs.
 */
export class PlayheadClockBus {
  private snap: PlayheadTickSnapshot = {
    playheadSec: 0,
    playing: false,
    shuttleSpeed: 1,
  };

  private readonly listeners = new Set<PlayheadListener>();

  getSnapshot(): PlayheadTickSnapshot {
    return this.snap;
  }

  publish(next: PlayheadTickSnapshot): void {
    this.snap = next;
    for (const fn of this.listeners) {
      fn(next);
    }
  }

  subscribe(listener: PlayheadListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * Binds playhead DOM `translate3d`, SMPTE timecode readout, and playback auto-page horizontal scrolling
 * directly to the 60fps `PlayheadClockBus`.
 */
export function usePlayheadDomBinding(params: {
  clockBus?: PlayheadClockBus;
  layouts: ReadonlyArray<SegmentLayout>;
  playheadElRef: RefObject<HTMLDivElement | null>;
  stepFps?: number;
  smpteElRef?: RefObject<HTMLElement | null>;
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
}): void {
  const { clockBus, layouts, playheadElRef, smpteElRef, scrollContainerRef, stepFps } = params;
  const layoutsRef = useRef(layouts);
  layoutsRef.current = layouts;

  useEffect(() => {
    if (!clockBus) return;
    return clockBus.subscribe((snap) => {
      const x = computePlayheadX(layoutsRef.current, snap.playheadSec);
      const absX = LABEL_OFFSET_PX + x;
      if (playheadElRef.current) {
        playheadElRef.current.style.transform = `translate3d(${absX}px, 0, 0)`;
      }
      if (smpteElRef?.current) {
        smpteElRef.current.textContent = formatSmpteTimecode(snap.playheadSec, stepFps);
      }
      const scroller = scrollContainerRef?.current;
      if (scroller && snap.playing && scroller.clientWidth > 160) {
        const viewLeft = scroller.scrollLeft;
        const viewRight = viewLeft + scroller.clientWidth - 36;
        if (absX > viewRight) {
          scroller.scrollLeft = Math.max(0, Math.round(absX - LABEL_OFFSET_PX - 24));
        } else if (absX < viewLeft + LABEL_OFFSET_PX && viewLeft > 0) {
          scroller.scrollLeft = Math.max(0, Math.round(absX - scroller.clientWidth * 0.75));
        }
      }
    });
  }, [clockBus, playheadElRef, smpteElRef, scrollContainerRef, stepFps]);
}
