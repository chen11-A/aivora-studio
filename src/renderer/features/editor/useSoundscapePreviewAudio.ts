import { useEffect, useRef, useState } from "react";
import type { ActionSfxKind, AmbiencePreset } from "@shared/types/domain";
import type { TimelineSegment } from "./useTimelinePlayback";

let scCtx: AudioContext | null = null;

function getCtx(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!scCtx || scCtx.state === "closed") scCtx = new Ctor();
  if (scCtx.state === "suspended") void scCtx.resume().catch(() => undefined);
  return scCtx;
}

function makeNoise(ctx: AudioContext, durSec: number, brown = false): AudioBuffer {
  const len = Math.max(1, Math.floor(ctx.sampleRate * durSec));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  let last = 0;
  for (let i = 0; i < len; i += 1) {
    const w = Math.random() * 2 - 1;
    if (brown) {
      last = (last + 0.03 * w) / 1.03;
      d[i] = Math.max(-1, Math.min(1, last * 3.2));
    } else {
      d[i] = w;
    }
  }
  return buf;
}

/** Plays a 1.6s procedural Web Audio audition sample of an ambience bed preset. */
export function previewAmbienceOnce(preset: AmbiencePreset): boolean {
  if (preset === "none") return false;
  try {
    const ctx = getCtx();
    if (!ctx) return false;
    const now = ctx.currentTime;
    const dur = 1.6;
    if (preset === "tension_drone") {
      for (const [f, a] of [[55, 0.18], [82.4, 0.09]] as const) {
        const osc = ctx.createOscillator();
        osc.type = "sine";
        osc.frequency.value = f;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, now);
        g.gain.linearRampToValueAtTime(a, now + 0.35);
        g.gain.linearRampToValueAtTime(0.001, now + dur);
        osc.connect(g).connect(ctx.destination);
        osc.start(now);
        osc.stop(now + dur + 0.02);
      }
      return true;
    }
    const src = ctx.createBufferSource();
    src.buffer = makeNoise(ctx, dur, preset === "night_wind" || preset === "indoor_room");
    const filt = ctx.createBiquadFilter();
    filt.type = "bandpass";
    filt.frequency.value =
      preset === "rain_night" ? 2200 : preset === "ancient_street" ? 1100 : preset === "night_wind" ? 420 : 280;
    filt.Q.value = preset === "rain_night" ? 0.5 : 1.1;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.16, now + 0.3);
    g.gain.linearRampToValueAtTime(0.001, now + dur);
    src.connect(filt).connect(g).connect(ctx.destination);
    src.start(now);
    src.stop(now + dur + 0.02);
    return true;
  } catch {
    return false;
  }
}

/** Plays an instant Web Audio audition sample of any of the 6 in-shot action SFX. */
export function previewActionSfxOnce(kind: ActionSfxKind): boolean {
  try {
    const ctx = getCtx();
    if (!ctx) return false;
    const now = ctx.currentTime;

    if (kind === "sword") {
      for (const [f, a, d] of [[2480, 0.16, 0.65], [3720, 0.1, 0.52]] as const) {
        const osc = ctx.createOscillator();
        osc.type = "sine";
        osc.frequency.value = f;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.001, now);
        g.gain.linearRampToValueAtTime(a, now + 0.012);
        g.gain.exponentialRampToValueAtTime(0.001, now + d);
        osc.connect(g).connect(ctx.destination);
        osc.start(now);
        osc.stop(now + d + 0.02);
      }
      return true;
    }
    if (kind === "heartbeat" || kind === "footstep") {
      const gap = kind === "heartbeat" ? 0.24 : 0.34;
      for (const offset of [0, gap]) {
        const t = now + offset;
        if (kind === "heartbeat") {
          const osc = ctx.createOscillator();
          osc.type = "sine";
          osc.frequency.setValueAtTime(offset === 0 ? 64 : 54, t);
          const g = ctx.createGain();
          g.gain.setValueAtTime(0.001, t);
          g.gain.linearRampToValueAtTime(0.32, t + 0.015);
          g.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
          osc.connect(g).connect(ctx.destination);
          osc.start(t);
          osc.stop(t + 0.22);
        } else {
          const src = ctx.createBufferSource();
          src.buffer = makeNoise(ctx, 0.14, true);
          const g = ctx.createGain();
          g.gain.setValueAtTime(0.24, t);
          g.gain.exponentialRampToValueAtTime(0.001, t + 0.13);
          src.connect(g).connect(ctx.destination);
          src.start(t);
          src.stop(t + 0.14);
        }
      }
      return true;
    }
    // door / thunder / impact
    const dur = kind === "thunder" ? 1.15 : 0.45;
    const src = ctx.createBufferSource();
    src.buffer = makeNoise(ctx, dur, true);
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = kind === "thunder" ? 320 : kind === "door" ? 720 : 1200;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, now);
    g.gain.linearRampToValueAtTime(0.34, now + 0.012);
    g.gain.exponentialRampToValueAtTime(0.001, now + dur);
    src.connect(lp).connect(g).connect(ctx.destination);
    src.start(now);
    src.stop(now + dur + 0.02);
    return true;
  } catch {
    return false;
  }
}

/**
 * Triggers Web Audio in-shot action SFX cues in real time as the Editor playhead crosses them.
 */
export function useSoundscapePreviewAudio(input: {
  segments: TimelineSegment[];
  playheadSec: number;
  playing: boolean;
}): { lastActionSfx: { kind: ActionSfxKind; seq: number } | null } {
  const { segments, playheadSec, playing } = input;
  const prevRef = useRef(playheadSec);
  const seqRef = useRef(0);
  const [lastActionSfx, setLastActionSfx] = useState<{ kind: ActionSfxKind; seq: number } | null>(null);

  useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = playheadSec;
    if (!playing || playheadSec <= prev || playheadSec - prev > 0.5) return;

    for (const seg of segments) {
      const cues = seg.shot.actionSfxCues;
      if (!cues || cues.length === 0) continue;
      for (const cue of cues) {
        const at = seg.startSec + Math.max(0, Math.min(seg.durationSec - 0.05, cue.offsetSec));
        if (prev < at && playheadSec >= at) {
          previewActionSfxOnce(cue.kind);
          seqRef.current += 1;
          setLastActionSfx({ kind: cue.kind, seq: seqRef.current });
        }
      }
    }
  }, [segments, playheadSec, playing]);

  useEffect(() => {
    if (!lastActionSfx) return;
    const timer = window.setTimeout(() => setLastActionSfx(null), 1100);
    return () => window.clearTimeout(timer);
  }, [lastActionSfx]);

  return { lastActionSfx };
}
