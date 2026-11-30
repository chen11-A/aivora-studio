import { useEffect, useRef, useState } from "react";
import type { SeamSfxKind } from "@shared/types/domain";
import type { TimelineSegment } from "./useTimelinePlayback";

let sharedCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedCtx || sharedCtx.state === "closed") {
    sharedCtx = new Ctor();
  }
  if (sharedCtx.state === "suspended") {
    void sharedCtx.resume().catch(() => undefined);
  }
  return sharedCtx;
}

function createNoiseBuffer(ctx: AudioContext, durationSec: number, pink: boolean): AudioBuffer {
  const len = Math.max(1, Math.floor(ctx.sampleRate * durationSec));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = buf.getChannelData(0);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  for (let i = 0; i < len; i += 1) {
    const white = Math.random() * 2 - 1;
    if (pink) {
      b0 = 0.997 * b0 + white * 0.029;
      b1 = 0.985 * b1 + white * 0.032;
      b2 = 0.950 * b2 + white * 0.048;
      data[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + white * 0.18) * 1.4));
    } else {
      data[i] = white;
    }
  }
  return buf;
}

/**
 * Pure Web Audio API real-time procedural preview for the 4 zero-copyright seam SFX
 * (`whoosh`, `hit`, `riser`, `chime`), mirroring the FFmpeg export SFX envelopes.
 */
export function previewSeamSfxOnce(kind: SeamSfxKind): boolean {
  if (kind === "none") return false;
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    const now = ctx.currentTime;

    if (kind === "whoosh" || kind === "riser") {
      const dur = kind === "whoosh" ? 0.65 : 1.05;
      const src = ctx.createBufferSource();
      src.buffer = createNoiseBuffer(ctx, dur, true);
      const filter = ctx.createBiquadFilter();
      filter.type = "bandpass";
      filter.frequency.setValueAtTime(kind === "whoosh" ? 450 : 380, now);
      filter.frequency.exponentialRampToValueAtTime(kind === "whoosh" ? 1600 : 2800, now + dur * 0.85);
      filter.Q.value = 0.9;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.28, now + (kind === "whoosh" ? 0.28 : 0.92));
      gain.gain.exponentialRampToValueAtTime(0.001, now + dur);
      src.connect(filter).connect(gain).connect(ctx.destination);
      src.start(now);
      src.stop(now + dur);
      return true;
    }

    if (kind === "hit") {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(92, now);
      osc.frequency.exponentialRampToValueAtTime(48, now + 0.55);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.42, now + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.72);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.75);
      return true;
    }

    // chime: 880 + 1320 + 1760 Hz warm bell triad
    for (const [freq, amp, dur] of [[880, 0.22, 0.95], [1320, 0.14, 0.8], [1760, 0.09, 0.65]] as const) {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(amp, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, now + dur);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now);
      osc.stop(now + dur + 0.02);
    }
    return true;
  } catch {
    return false;
  }
}

const SFX_PREROLL_SEC: Record<Exclude<SeamSfxKind, "none">, number> = {
  whoosh: 0.3,
  hit: 0.04,
  riser: 0.95,
  chime: 0.05,
};

/**
 * Triggers real-time Web Audio seam SFX whenever live Editor playback crosses a shot seam.
 */
export function useSeamPreviewAudio(input: {
  segments: TimelineSegment[];
  playheadSec: number;
  playing: boolean;
}): { lastTriggeredSfx: { kind: SeamSfxKind; seq: number } | null } {
  const { segments, playheadSec, playing } = input;
  const prevPlayheadRef = useRef(playheadSec);
  const seqRef = useRef(0);
  const [lastTriggeredSfx, setLastTriggeredSfx] = useState<{ kind: SeamSfxKind; seq: number } | null>(null);

  useEffect(() => {
    const prev = prevPlayheadRef.current;
    prevPlayheadRef.current = playheadSec;
    if (!playing || playheadSec <= prev || playheadSec - prev > 0.5) return;

    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      const kind = seg.shot.seamSfxType ?? "none";
      if (kind === "none") continue;
      const triggerAt = Math.max(0, seg.endSec - SFX_PREROLL_SEC[kind]);
      if (prev < triggerAt && playheadSec >= triggerAt) {
        previewSeamSfxOnce(kind);
        seqRef.current += 1;
        setLastTriggeredSfx({ kind, seq: seqRef.current });
      }
    }
  }, [segments, playheadSec, playing]);

  useEffect(() => {
    if (!lastTriggeredSfx) return;
    const timer = window.setTimeout(() => setLastTriggeredSfx(null), 1100);
    return () => window.clearTimeout(timer);
  }, [lastTriggeredSfx]);

  return { lastTriggeredSfx };
}
