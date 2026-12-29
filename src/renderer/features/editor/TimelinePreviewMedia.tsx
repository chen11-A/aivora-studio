import { useEffect, useRef, type CSSProperties } from "react";
import { previewSegmentPosition } from "@shared/preview-timeline";
import type { PreservedNativeAudio } from "@shared/types/domain";
import type { ShuttleSpeed } from "./usePlayheadClock";
import type { TimelineSegment } from "./useTimelinePlayback";

export function TimelinePreviewMedia(props: {
  src: string; isVideo: boolean; segment: TimelineSegment; timeSec: number;
  playing: boolean; shuttleSpeed?: ShuttleSpeed; prewarm?: boolean; volume?: number; style?: CSSProperties; alt?: string;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);
  const heldFrameRef = useRef<{ src: string; target: number } | null>(null);
  const position = previewSegmentPosition(props.segment, props.timeSec);
  const shuttleSpeed = props.shuttleSpeed ?? 1;
  const sync = () => {
    const el = ref.current;
    if (!el) return;
    const isReverseShuttle = props.playing && shuttleSpeed < 0;
    const nextRate = Math.min(16, Math.max(0.25, props.segment.playbackRate * (shuttleSpeed > 0 ? shuttleSpeed : 1)));
    if (el.playbackRate !== nextRate) el.playbackRate = nextRate;
    const nextVol = Math.max(0, Math.min(1, props.volume ?? 1));
    if (Math.abs(el.volume - nextVol) > 0.0005) el.volume = nextVol;
    // trimOut is exclusive. Use the actual decoded frame PTS supplied by main, even when
    // the source continues after the selection or uses a variable frame rate.
    // A rounded PTS can land just before the last frame. Keep paused seeks
    // inside the requested frame while respecting the exclusive trim boundary.
    const last = props.segment.lastIncludedVideoTimeSec;
    const stepping = !props.playing && !position.inFreezeTail && last != null &&
      position.sourceVideoTimeSec < props.segment.trimOutSec;
    const target = stepping ? position.sourceVideoTimeSec :
      Math.min(position.sourceVideoTimeSec, last ?? props.segment.trimInSec);
    const enteringHold = position.inFreezeTail &&
      (heldFrameRef.current?.src !== props.src || heldFrameRef.current.target !== target);
    if (!position.inFreezeTail) heldFrameRef.current = null;
    const tolerance = stepping ? 0.000001 : isReverseShuttle ? 0.04 : props.playing && !position.inFreezeTail ? 0.12 * Math.max(1, shuttleSpeed) : 0.005;
    if (el.readyState >= 1) {
      if (enteringHold || Math.abs(el.currentTime - target) > tolerance) el.currentTime = target;
      if (enteringHold) heldFrameRef.current = { src: props.src, target };
    }
    if (props.playing && !position.inFreezeTail && !isReverseShuttle) {
      if (el.paused) void el.play().catch(() => undefined);
    } else if (!el.paused || enteringHold || !props.playing || isReverseShuttle) {
      el.pause();
    }
  };
  useEffect(sync, [props.src, props.playing, props.segment, props.timeSec, props.volume, shuttleSpeed]);
  return props.isVideo
    ? <video ref={ref} src={props.src} playsInline muted={!!props.prewarm}
        preload={props.prewarm ? "auto" : undefined} aria-hidden={props.prewarm}
        data-testid={props.prewarm ? "prewarm-next-video" : undefined} data-prewarm={props.prewarm}
        onLoadedMetadata={sync} onLoadedData={sync} style={props.style} className={props.prewarm ? "pointer-events-none absolute inset-0 opacity-0 -z-10" : "w-full h-full object-contain bg-black"} />
    : <img src={props.src} alt={props.alt ?? ""} style={props.style} className="w-full h-full object-cover" />;
}

export function TimelinePreviewSpeech(props: {
  src: string;
  segment: TimelineSegment;
  timeSec: number;
  playing: boolean;
  volume: number;
  audioStartSec?: number;
}) {
  const ref = useRef<HTMLAudioElement | null>(null);
  const sync = () => {
    const el = ref.current;
    if (!el) return;
    const baseStart = props.audioStartSec ?? props.segment.startSec;
    const local = Math.max(0, props.timeSec - baseStart);
    const target = (props.segment.speechOffsetSec ?? 0) + local;
    const ended = props.segment.spokenDurationSec != null && local >= props.segment.spokenDurationSec;
    const nextVol = Math.max(0, Math.min(1, props.volume));
    if (Math.abs(el.volume - nextVol) > 0.0005) el.volume = nextVol;
    if (el.readyState >= 1 && !ended && Math.abs(el.currentTime - target) > (props.playing ? 0.12 : 0.005)) el.currentTime = target;
    if (props.playing && !ended) {
      if (el.paused) void el.play().catch(() => undefined);
    } else if (!el.paused || ended || !props.playing) {
      el.pause();
    }
  };
  useEffect(sync, [props.src, props.playing, props.segment, props.timeSec, props.volume, props.audioStartSec]);
  return <audio ref={ref} src={props.src} onLoadedMetadata={sync} />;
}

export function TimelinePreviewPreservedAudio(props: {
  src: string; preserved: PreservedNativeAudio; segment: TimelineSegment; timeSec: number; playing: boolean; volume: number;
}) {
  const ref = useRef<HTMLAudioElement | null>(null);
  const sync = () => {
    const el = ref.current;
    if (!el) return;
    const rate = Math.max(0.5, Math.min(2, props.preserved.playbackRate || 1));
    const local = Math.max(0, props.timeSec - props.segment.startSec);
    const span = Math.max(0, props.preserved.trimOutSec - props.preserved.trimInSec);
    const active = local >= props.preserved.offsetSec && local < props.preserved.offsetSec + span / rate;
    const target = Math.min(props.preserved.trimOutSec, props.preserved.trimInSec + Math.max(0, local - props.preserved.offsetSec) * rate);
    if (el.playbackRate !== rate) el.playbackRate = rate;
    const nextVol = Math.max(0, Math.min(1, props.volume));
    if (Math.abs(el.volume - nextVol) > 0.0005) el.volume = nextVol;
    if (el.readyState >= 1 && active && Math.abs(el.currentTime - target) > (props.playing ? 0.12 : 0.005)) el.currentTime = target;
    if (props.playing && active) {
      if (el.paused) void el.play().catch(() => undefined);
    } else if (!el.paused || !active || !props.playing) {
      el.pause();
    }
  };
  useEffect(sync, [props.src, props.playing, props.preserved, props.segment, props.timeSec, props.volume]);
  return <audio ref={ref} src={props.src} onLoadedMetadata={sync} />;
}
