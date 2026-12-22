import { useEffect, useRef, type CSSProperties } from "react";
import { previewSegmentPosition } from "@shared/preview-timeline";
import type { PreservedNativeAudio } from "@shared/types/domain";
import type { TimelineSegment } from "./useTimelinePlayback";

export function TimelinePreviewMedia(props: {
  src: string; isVideo: boolean; segment: TimelineSegment; timeSec: number;
  playing: boolean; volume?: number; style?: CSSProperties; alt?: string;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);
  const heldFrameRef = useRef<{ src: string; target: number } | null>(null);
  const position = previewSegmentPosition(props.segment, props.timeSec);
  const sync = () => {
    const el = ref.current;
    if (!el) return;
    el.playbackRate = props.segment.playbackRate;
    el.volume = Math.max(0, Math.min(1, props.volume ?? 1));
    // trimOut is exclusive. Use the actual decoded frame PTS supplied by main, even when
    // the source continues after the selection or uses a variable frame rate.
    const target = Math.min(position.sourceVideoTimeSec, props.segment.lastIncludedVideoTimeSec ?? props.segment.trimInSec);
    const enteringHold = position.inFreezeTail &&
      (heldFrameRef.current?.src !== props.src || heldFrameRef.current.target !== target);
    if (!position.inFreezeTail) heldFrameRef.current = null;
    const tolerance = props.playing && !position.inFreezeTail ? 0.12 : 0.005;
    if (el.readyState >= 1) {
      if (enteringHold || Math.abs(el.currentTime - target) > tolerance) el.currentTime = target;
      if (enteringHold) heldFrameRef.current = { src: props.src, target };
    }
    if (props.playing && !position.inFreezeTail) void el.play().catch(() => undefined);
    else el.pause();
  };
  useEffect(sync, [props.src, props.playing, props.segment, props.timeSec, props.volume]);
  return props.isVideo
    ? <video ref={ref} src={props.src} playsInline onLoadedMetadata={sync} onLoadedData={sync} style={props.style} className="w-full h-full object-contain bg-black" />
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
    el.volume = Math.max(0, Math.min(1, props.volume));
    if (el.readyState >= 1 && !ended && Math.abs(el.currentTime - target) > (props.playing ? 0.12 : 0.005)) el.currentTime = target;
    if (props.playing && !ended) void el.play().catch(() => undefined);
    else el.pause();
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
    el.playbackRate = rate;
    el.volume = Math.max(0, Math.min(1, props.volume));
    if (el.readyState >= 1 && active && Math.abs(el.currentTime - target) > (props.playing ? 0.12 : 0.005)) el.currentTime = target;
    if (props.playing && active) void el.play().catch(() => undefined);
    else el.pause();
  };
  useEffect(sync, [props.src, props.playing, props.preserved, props.segment, props.timeSec, props.volume]);
  return <audio ref={ref} src={props.src} onLoadedMetadata={sync} />;
}
