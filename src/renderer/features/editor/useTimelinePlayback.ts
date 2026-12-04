import { useEffect, useMemo, useRef, useState } from "react";
import { previewSegmentPosition, type EpisodePreviewTimeline, type PreviewSegment } from "@shared/preview-timeline";
import type { Shot } from "@shared/types/domain";

export type TimelineSegment = PreviewSegment;

export type ActiveSeamWindow = {
  seamIndex: number;
  cutTimeSec: number;
  startSec: number;
  endSec: number;
};

/** The clock consumes only windows from the same finalized plan as MP4 export. */
export function useTimelinePlayback(shots: Shot[], timeline: EpisodePreviewTimeline | null) {
  const segments = useMemo<TimelineSegment[]>(() => {
    if (!timeline) return [];
    const byId = new Map(shots.map((shot) => [shot.id, shot]));
    return timeline.windows.flatMap(({ shotId, ...win }) => {
      const shot = byId.get(shotId);
      return shot ? [{ ...win, shot }] : [];
    });
  }, [shots, timeline]);
  const totalSec = timeline?.totalDurationSec ?? 0;

  const [playing, setPlaying] = useState(false);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [seekMotion, setSeekMotion] = useState<"glide" | "instant">("glide");
  const [seamWindow, setSeamWindow] = useState<ActiveSeamWindow | null>(null);
  const lastFrameRef = useRef<number | null>(null);
  const seamEndSecRef = useRef<number | null>(null);

  const clearSeamWindow = () => {
    seamEndSecRef.current = null;
    setSeamWindow(null);
  };

  useEffect(() => {
    if (timeline) {
      setPlayheadSec((prev) => Math.min(prev, totalSec));
    } else {
      seamEndSecRef.current = null;
      setSeamWindow(null);
      setPlaying(false);
    }
  }, [timeline, totalSec]);

  useEffect(() => {
    if (!playing || totalSec <= 0) {
      lastFrameRef.current = null;
      return;
    }
    setSeekMotion("instant");
    let rafId = 0;
    const tick = (now: number) => {
      if (lastFrameRef.current === null) {
        lastFrameRef.current = now;
      }
      const deltaSec = Math.min(0.1, (now - lastFrameRef.current) / 1000);
      lastFrameRef.current = now;
      const stopAt = seamEndSecRef.current !== null ? Math.min(totalSec, seamEndSecRef.current) : totalSec;

      setPlayheadSec((prev) => {
        const next = prev + deltaSec;
        if (next >= stopAt) {
          seamEndSecRef.current = null;
          setSeamWindow(null);
          setPlaying(false);
          return stopAt;
        }
        return next;
      });
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [playing, totalSec]);

  const activeSegment = useMemo(() => {
    if (segments.length === 0) return null;
    let lo = 0;
    let hi = segments.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (playheadSec < segments[mid]!.endSec) hi = mid;
      else lo = mid + 1;
    }
    return segments[lo] ?? segments[segments.length - 1] ?? null;
  }, [segments, playheadSec]);

  const seekToTime = (sec: number, motion: "glide" | "instant" = "glide") => {
    if (!timeline) return;
    clearSeamWindow();
    const clamped = Math.max(0, Math.min(totalSec, sec));
    setSeekMotion(motion);
    setPlayheadSec(clamped);
  };

  const seekToShot = (index: number) => {
    const seg = segments[index];
    if (!seg) return;
    clearSeamWindow();
    setSeekMotion("glide");
    setPlayheadSec(seg.startSec);
  };

  const stepBySec = (deltaSec: number) => {
    if (!timeline) return;
    clearSeamWindow();
    setPlaying(false);
    setSeekMotion("instant");
    setPlayheadSec((prev) => Number(Math.max(0, Math.min(totalSec, prev + deltaSec)).toFixed(2)));
  };

  const togglePlay = () => {
    if (totalSec <= 0) return;
    clearSeamWindow();
    if (playing) {
      setPlaying(false);
      return;
    }
    setSeekMotion("instant");
    if (playheadSec >= totalSec - 0.05) {
      setPlayheadSec(0);
    }
    setPlaying(true);
  };

  const playSeamWindow = (cutTimeSec: number, seamIndex: number, halfWindowSec = 1.0) => {
    if (!timeline || totalSec <= 0) return;
    const startSec = Number(Math.max(0, cutTimeSec - halfWindowSec).toFixed(3));
    const endSec = Number(Math.min(totalSec, cutTimeSec + halfWindowSec).toFixed(3));
    seamEndSecRef.current = endSec;
    setSeamWindow({ seamIndex, cutTimeSec, startSec, endSec });
    lastFrameRef.current = null;
    setSeekMotion("instant");
    setPlayheadSec(startSec);
    setPlaying(true);
  };

  const pause = () => {
    clearSeamWindow();
    setPlaying(false);
  };

  const resetToStart = () => {
    clearSeamWindow();
    setPlaying(false);
    setSeekMotion("glide");
    setPlayheadSec(0);
  };

  const position = activeSegment
    ? previewSegmentPosition(activeSegment, playheadSec)
    : { offsetInShotSec: 0, inFreezeTail: false, sourceVideoTimeSec: 0 };
  const { offsetInShotSec, inFreezeTail, sourceVideoTimeSec } = position;
  const playbackRate = activeSegment?.playbackRate ?? 1;

  return {
    segments,
    totalSec,
    playing,
    playheadSec,
    seekMotion,
    seamWindow,
    activeSegment,
    offsetInShotSec,
    playbackRate,
    inFreezeTail,
    sourceVideoTimeSec,
    togglePlay,
    playSeamWindow,
    pause,
    seekToTime,
    seekToShot,
    stepBySec,
    resetToStart,
  };
}
