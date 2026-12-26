import { useEffect, useMemo, useRef, useState } from "react";
import { previewSegmentPosition, type EpisodePreviewTimeline, type PreviewSegment } from "@shared/preview-timeline";
import type { Shot } from "@shared/types/domain";
import { PlayheadClockBus, type ShuttleSpeed } from "./usePlayheadClock";

export type TimelineSegment = PreviewSegment;

export type ActiveSeamWindow = {
  seamIndex: number;
  cutTimeSec: number;
  startSec: number;
  endSec: number;
};

const FORWARD_SHUTTLE_LADDER: ShuttleSpeed[] = [1, 2, 4];
const REVERSE_SHUTTLE_LADDER: ShuttleSpeed[] = [-1, -2, -4];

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

  const [clockBus] = useState(() => new PlayheadClockBus());
  const [playing, setPlaying] = useState(false);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [shuttleSpeed, setShuttleSpeed] = useState<ShuttleSpeed>(1);
  const [seekMotion, setSeekMotion] = useState<"glide" | "instant">("glide");
  const [seamWindow, setSeamWindow] = useState<ActiveSeamWindow | null>(null);
  const lastFrameRef = useRef<number | null>(null);
  const seamStartSecRef = useRef<number | null>(null);
  const seamEndSecRef = useRef<number | null>(null);
  const shuttleSpeedRef = useRef<ShuttleSpeed>(1);
  shuttleSpeedRef.current = shuttleSpeed;

  const clearSeamWindow = () => {
    seamStartSecRef.current = null;
    seamEndSecRef.current = null;
    setSeamWindow(null);
  };

  useEffect(() => {
    clockBus.publish({ playheadSec, playing, shuttleSpeed });
  }, [clockBus, playheadSec, playing, shuttleSpeed]);

  useEffect(() => {
    if (timeline) {
      setPlayheadSec((prev) => Math.min(prev, totalSec));
    } else {
      clearSeamWindow();
      setPlaying(false);
      setShuttleSpeed(1);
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
      const speed = shuttleSpeedRef.current;
      const stopMax =
        seamEndSecRef.current !== null ? Math.min(totalSec, seamEndSecRef.current) : totalSec;
      const stopMin =
        seamStartSecRef.current !== null ? Math.max(0, seamStartSecRef.current) : 0;

      setPlayheadSec((prev) => {
        const next = prev + deltaSec * speed;
        if (speed > 0 && next >= stopMax) {
          clearSeamWindow();
          setPlaying(false);
          setShuttleSpeed(1);
          clockBus.publish({ playheadSec: stopMax, playing: false, shuttleSpeed: 1 });
          return stopMax;
        }
        if (speed < 0 && next <= stopMin) {
          clearSeamWindow();
          setPlaying(false);
          setShuttleSpeed(1);
          clockBus.publish({ playheadSec: stopMin, playing: false, shuttleSpeed: 1 });
          return stopMin;
        }
        clockBus.publish({ playheadSec: next, playing: true, shuttleSpeed: speed });
        return next;
      });
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [clockBus, playing, totalSec]);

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
    clockBus.publish({ playheadSec: clamped, playing, shuttleSpeed });
  };

  const seekToShot = (index: number, offsetSec = 0, motion: "glide" | "instant" = "glide") => {
    const seg = segments[index];
    if (!seg) return;
    // During a dissolve the outgoing shot owns the playhead until its exclusive end.
    // Direct shot selection must land where activeSegment resolves to this shot.
    const firstActive = Math.max(seg.startSec, segments[index - 1]?.endSec ?? 0);
    seekToTime(Math.max(firstActive, Math.min(seg.endSec - 0.001, seg.startSec + offsetSec)), motion);
  };

  const stepBySec = (deltaSec: number) => {
    if (!timeline) return;
    clearSeamWindow();
    setPlaying(false);
    setShuttleSpeed(1);
    setSeekMotion("instant");
    setPlayheadSec((prev) => Number(Math.max(0, Math.min(totalSec, prev + deltaSec)).toFixed(2)));
  };

  /** Exact single-frame step (e.g. `,` = `-1` frame, `.` = `+1` frame at 30fps). */
  const stepFrames = (frameDelta: number, fps = 30) => {
    if (!timeline || totalSec <= 0) return;
    clearSeamWindow();
    setPlaying(false);
    setShuttleSpeed(1);
    setSeekMotion("instant");
    const safeFps = Math.max(1, Math.round(fps));
    setPlayheadSec((prev) => {
      const curFrame = Math.round(prev * safeFps);
      const nextSec = (curFrame + frameDelta) / safeFps;
      return Math.max(0, Math.min(totalSec, nextSec));
    });
  };

  const togglePlay = () => {
    if (totalSec <= 0) return;
    clearSeamWindow();
    if (playing) {
      setPlaying(false);
      setShuttleSpeed(1);
      return;
    }
    setShuttleSpeed(1);
    setSeekMotion("instant");
    if (playheadSec >= totalSec - 0.05) {
      setPlayheadSec(0);
    }
    setPlaying(true);
  };

  /** `L` key NLE forward shuttle: paused/reverse -> `1x`, then `1x -> 2x -> 4x`. */
  const shuttleForward = () => {
    if (totalSec <= 0) return;
    clearSeamWindow();
    setSeekMotion("instant");
    if (!playing || shuttleSpeed < 0) {
      if (playheadSec >= totalSec - 0.05) setPlayheadSec(0);
      setShuttleSpeed(1);
      setPlaying(true);
      return;
    }
    const idx = FORWARD_SHUTTLE_LADDER.indexOf(shuttleSpeed);
    const next = FORWARD_SHUTTLE_LADDER[Math.min(FORWARD_SHUTTLE_LADDER.length - 1, idx + 1)] ?? 4;
    setShuttleSpeed(next);
  };

  /** `J` key NLE reverse shuttle: paused/forward -> `-1x`, then `-1x -> -2x -> -4x`. */
  const shuttleReverse = () => {
    if (totalSec <= 0) return;
    clearSeamWindow();
    setSeekMotion("instant");
    if (!playing || shuttleSpeed > 0) {
      if (playheadSec <= 0.02) setPlayheadSec(totalSec);
      setShuttleSpeed(-1);
      setPlaying(true);
      return;
    }
    const idx = REVERSE_SHUTTLE_LADDER.indexOf(shuttleSpeed);
    const next = REVERSE_SHUTTLE_LADDER[Math.min(REVERSE_SHUTTLE_LADDER.length - 1, idx + 1)] ?? -4;
    setShuttleSpeed(next);
  };

  /** `K` key NLE shuttle stop. */
  const shuttleStop = () => {
    clearSeamWindow();
    setPlaying(false);
    setShuttleSpeed(1);
  };

  const playSeamWindow = (cutTimeSec: number, seamIndex: number, halfWindowSec = 1.0) => {
    if (!timeline || totalSec <= 0) return;
    const startSec = Number(Math.max(0, cutTimeSec - halfWindowSec).toFixed(3));
    const endSec = Number(Math.min(totalSec, cutTimeSec + halfWindowSec).toFixed(3));
    seamStartSecRef.current = startSec;
    seamEndSecRef.current = endSec;
    setSeamWindow({ seamIndex, cutTimeSec, startSec, endSec });
    lastFrameRef.current = null;
    setShuttleSpeed(1);
    setSeekMotion("instant");
    setPlayheadSec(startSec);
    setPlaying(true);
  };

  const pause = () => {
    clearSeamWindow();
    setPlaying(false);
    setShuttleSpeed(1);
  };

  const resetToStart = () => {
    clearSeamWindow();
    setPlaying(false);
    setShuttleSpeed(1);
    setSeekMotion("glide");
    setPlayheadSec(0);
  };

  const position = activeSegment
    ? previewSegmentPosition(activeSegment, playheadSec)
    : { offsetInShotSec: 0, inFreezeTail: false, sourceVideoTimeSec: 0 };
  const { offsetInShotSec, inFreezeTail, sourceVideoTimeSec } = position;
  const playbackRate = (activeSegment?.playbackRate ?? 1) * Math.max(1, Math.abs(shuttleSpeed));

  return {
    clockBus,
    segments,
    totalSec,
    playing,
    playheadSec,
    shuttleSpeed,
    seekMotion,
    seamWindow,
    activeSegment,
    offsetInShotSec,
    playbackRate,
    inFreezeTail,
    sourceVideoTimeSec,
    togglePlay,
    shuttleForward,
    shuttleReverse,
    shuttleStop,
    stepFrames,
    playSeamWindow,
    pause,
    seekToTime,
    seekToShot,
    stepBySec,
    resetToStart,
  };
}
