import path from "node:path";
import type { ActionSfxKind, AmbiencePreset, ProjectWorkspace, Shot } from "../../shared/types/domain";
import { AUDIO_ENC, BASE_FFMPEG } from "./ffmpeg-presets";
import { runFfmpegWithFilterScript } from "./filter-script";
import { buildSmoothDuckingFilter } from "./motion-filters";

type ExecStep = (
  bin: string,
  args: string[],
  opts?: { cwd?: string },
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Generates deterministic, zero-copyright 48kHz stereo FFmpeg lavfi ambience beds.
 * Every bed is strictly band-shaped so it sits smoothly beneath speech (-24 to -30 dB) without muddiness.
 */
export function buildAmbienceFilterExpr(
  preset: Exclude<AmbiencePreset, "none">,
  totalDurSec: number,
  outLabel: string,
): string {
  const dur = Math.max(0.2, Number(totalDurSec.toFixed(3)));
  const fadeIn = Math.min(0.6, dur * 0.25).toFixed(3);
  const fadeOut = Math.min(0.8, dur * 0.25).toFixed(3);
  const fadeOutStart = Math.max(0, dur - Number(fadeOut)).toFixed(3);
  const env = `afade=t=in:st=0:d=${fadeIn},afade=t=out:st=${fadeOutStart}:d=${fadeOut}`;

  if (preset === "rain_night") {
    return (
      `anoisesrc=c=pink:r=48000:d=${dur}:a=0.45,aformat=channel_layouts=stereo,` +
      `highpass=f=600,lowpass=f=6800,tremolo=f=0.35:d=0.18[${outLabel}_rain];` +
      `anoisesrc=c=brown:r=48000:d=${dur}:a=0.35,aformat=channel_layouts=stereo,` +
      `highpass=f=70,lowpass=f=320[${outLabel}_air];` +
      `[${outLabel}_rain][${outLabel}_air]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,${env}[${outLabel}]`
    );
  }
  if (preset === "night_wind") {
    return (
      `anoisesrc=c=brown:r=48000:d=${dur}:a=0.65,aformat=channel_layouts=stereo,` +
      `highpass=f=140,lowpass=f=980,tremolo=f=0.22:d=0.45,${env}[${outLabel}]`
    );
  }
  if (preset === "ancient_street") {
    return (
      `anoisesrc=c=pink:r=48000:d=${dur}:a=0.25,aformat=channel_layouts=stereo,highpass=f=220,lowpass=f=1800[${outLabel}_bed];` +
      `sine=f=4200:r=48000:d=${dur},aformat=channel_layouts=stereo,volume=0.05,tremolo=f=6.5:d=0.92,tremolo=f=0.45:d=0.85[${outLabel}_crk];` +
      `[${outLabel}_bed][${outLabel}_crk]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,${env}[${outLabel}]`
    );
  }
  if (preset === "indoor_room") {
    return (
      `anoisesrc=c=brown:r=48000:d=${dur}:a=0.22,aformat=channel_layouts=stereo,` +
      `highpass=f=90,lowpass=f=680,${env}[${outLabel}]`
    );
  }
  // tension_drone: subtle dark 55Hz + 82.4Hz cinema tension bed
  return (
    `sine=f=55:r=48000:d=${dur},aformat=channel_layouts=stereo,volume=0.28,tremolo=f=0.25:d=0.22[${outLabel}_d1];` +
    `sine=f=82.4:r=48000:d=${dur},aformat=channel_layouts=stereo,volume=0.14,tremolo=f=0.18:d=0.3[${outLabel}_d2];` +
    `[${outLabel}_d1][${outLabel}_d2]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,${env}[${outLabel}]`
  );
}

/**
 * Generates calibrated, zero-copyright 48kHz stereo in-shot action SFX via FFmpeg lavfi.
 */
export function buildActionSfxFilterExpr(kind: ActionSfxKind, outLabel: string): string {
  if (kind === "door") {
    // Low wooden latch click + resonant door thud
    return (
      `anoisesrc=c=brown:r=48000:d=0.48:a=0.95,aformat=channel_layouts=stereo,highpass=f=90,lowpass=f=850,volume=2.2,` +
      `afade=t=in:st=0:d=0.015,afade=t=out:st=0.08:d=0.40:curve=exp[${outLabel}_thud];` +
      `sine=f=135:r=48000:d=0.32,aformat=channel_layouts=stereo,volume=1.8,afade=t=in:st=0:d=0.008,afade=t=out:st=0.04:d=0.28:curve=exp[${outLabel}_low];` +
      `[${outLabel}_thud][${outLabel}_low]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[${outLabel}]`
    );
  }
  if (kind === "thunder") {
    return (
      `anoisesrc=c=brown:r=48000:d=1.45:a=0.95,aformat=channel_layouts=stereo,highpass=f=38,lowpass=f=360,volume=2.8,` +
      `tremolo=f=4.2:d=0.35,afade=t=in:st=0:d=0.04,afade=t=out:st=0.28:d=1.15:curve=qsin[${outLabel}]`
    );
  }
  if (kind === "sword") {
    // Metallic shimmer triad + sharp steel swipe
    return (
      `sine=f=2480:r=48000:d=0.82,aformat=channel_layouts=stereo,volume=1.6,afade=t=in:st=0:d=0.012,afade=t=out:st=0.08:d=0.74:curve=exp[${outLabel}_s1];` +
      `sine=f=3720:r=48000:d=0.68,aformat=channel_layouts=stereo,volume=1.1,afade=t=in:st=0:d=0.01,afade=t=out:st=0.06:d=0.62:curve=exp[${outLabel}_s2];` +
      `anoisesrc=c=white:r=48000:d=0.34:a=0.7,aformat=channel_layouts=stereo,highpass=f=2400,lowpass=f=7600,volume=1.6,afade=t=in:st=0:d=0.02,afade=t=out:st=0.09:d=0.25[${outLabel}_sw];` +
      `[${outLabel}_s1][${outLabel}_s2][${outLabel}_sw]amix=inputs=3:duration=first:dropout_transition=0:normalize=0[${outLabel}]`
    );
  }
  if (kind === "footstep") {
    // Two distinct footsteps 0.34s apart
    return (
      `anoisesrc=c=brown:r=48000:d=0.14:a=0.9,aformat=channel_layouts=stereo,highpass=f=80,lowpass=f=640,volume=2.2,afade=t=in:st=0:d=0.008,afade=t=out:st=0.03:d=0.11[${outLabel}_f1];` +
      `anoisesrc=c=brown:r=48000:d=0.14:a=0.85,aformat=channel_layouts=stereo,highpass=f=90,lowpass=f=700,volume=2.0,afade=t=in:st=0:d=0.008,afade=t=out:st=0.03:d=0.11,adelay=340|340[${outLabel}_f2];` +
      `[${outLabel}_f1][${outLabel}_f2]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[${outLabel}]`
    );
  }
  if (kind === "heartbeat") {
    // Double lub-dub 65Hz pulse
    return (
      `sine=f=62:r=48000:d=0.22,aformat=channel_layouts=stereo,volume=2.8,afade=t=in:st=0:d=0.012,afade=t=out:st=0.05:d=0.17:curve=qsin[${outLabel}_h1];` +
      `sine=f=54:r=48000:d=0.26,aformat=channel_layouts=stereo,volume=2.4,afade=t=in:st=0:d=0.012,afade=t=out:st=0.06:d=0.20:curve=qsin,adelay=240|240[${outLabel}_h2];` +
      `[${outLabel}_h1][${outLabel}_h2]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[${outLabel}]`
    );
  }
  // impact: crisp desk slam / punch hit
  return (
    `sine=f=78:r=48000:d=0.55,aformat=channel_layouts=stereo,volume=3.0,afade=t=in:st=0:d=0.006,afade=t=out:st=0.05:d=0.50:curve=exp[${outLabel}_i1];` +
    `anoisesrc=c=pink:r=48000:d=0.22:a=0.95,aformat=channel_layouts=stereo,highpass=f=120,lowpass=f=1800,volume=2.1,afade=t=in:st=0:d=0.005,afade=t=out:st=0.03:d=0.19[${outLabel}_i2];` +
    `[${outLabel}_i1][${outLabel}_i2]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[${outLabel}]`
  );
}

/**
 * Mixes the 4-layer soundscape (episode ambience bed + per-shot timestamped action SFX cues)
 * onto an existing pre-master MP4 with `-c:v copy` (zero video re-encoding).
 */
export async function mixEpisodeSoundscapeLayer(input: {
  workspace: ProjectWorkspace;
  episodeId: string;
  epShots: ReadonlyArray<Shot>;
  shotWindows: ReadonlyArray<{ startSec: number; endSec: number }>;
  duckWindows: Array<{ start: number; end: number }>;
  totalDurationSec: number;
  scratchDir: string;
  sourceVideoFile: string;
  ffmpegPath: string;
  run: ExecStep;
}): Promise<{ outputVideoFile: string; hasAmbience: boolean; actionSfxCount: number }> {
  const ep = input.workspace.episodes.find((e) => e.id === input.episodeId);
  const ambiencePreset = ep?.ambiencePreset ?? "none";
  const ambienceVolDb = Math.max(-42, Math.min(-6, ep?.ambienceVolumeDb ?? -26));
  const hasAmbience = ambiencePreset !== "none";

  const actionEvents: Array<{ kind: ActionSfxKind; atSec: number; volumeDb: number }> = [];
  for (let i = 0; i < input.epShots.length; i += 1) {
    const shot = input.epShots[i]!;
    const win = input.shotWindows[i];
    if (!win || !shot.actionSfxCues || shot.actionSfxCues.length === 0) continue;
    const shotDur = Math.max(0.1, win.endSec - win.startSec);
    for (const cue of shot.actionSfxCues) {
      if (!Number.isFinite(cue.offsetSec) || cue.offsetSec < 0 || cue.offsetSec >= shotDur - 0.05) {
        continue;
      }
      actionEvents.push({
        kind: cue.kind,
        atSec: Number((win.startSec + cue.offsetSec).toFixed(3)),
        volumeDb: Math.max(-30, Math.min(0, cue.volumeDb ?? -10)),
      });
    }
  }

  if (!hasAmbience && actionEvents.length === 0) {
    return { outputVideoFile: input.sourceVideoFile, hasAmbience: false, actionSfxCount: 0 };
  }

  const totalDur = Math.max(0.2, Number(input.totalDurationSec.toFixed(3)));
  const soundscapeWav = path.join(input.scratchDir, "soundscape_bus.wav");
  const filterParts: string[] = [
    `anullsrc=r=48000:cl=stereo,atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[sc_bed]`,
  ];
  const mixInputs: string[] = ["[sc_bed]"];

  if (hasAmbience) {
    const duckFilter = buildSmoothDuckingFilter(ambienceVolDb, input.duckWindows, 5);
    filterParts.push(buildAmbienceFilterExpr(ambiencePreset, totalDur, "amb_raw"));
    filterParts.push(`[amb_raw]${duckFilter}[amb_out]`);
    mixInputs.push("[amb_out]");
  }

  for (let i = 0; i < actionEvents.length; i += 1) {
    const ev = actionEvents[i]!;
    const delayMs = Math.max(0, Math.round(ev.atSec * 1000));
    filterParts.push(buildActionSfxFilterExpr(ev.kind, `asfx_raw_${i}`));
    filterParts.push(
      `[asfx_raw_${i}]volume=${ev.volumeDb}dB,adelay=${delayMs}|${delayMs}[asfx_${i}]`,
    );
    mixInputs.push(`[asfx_${i}]`);
  }

  filterParts.push(
    `${mixInputs.join("")}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0,` +
      `atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[scout]`,
  );

  await runFfmpegWithFilterScript({
    ffmpegPath: input.ffmpegPath,
    scratchDir: input.scratchDir,
    beforeFilterArgs: [...BASE_FFMPEG],
    filterComplex: filterParts.join(";"),
    afterFilterArgs: ["-map", "[scout]", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", soundscapeWav],
    run: input.run,
  });

  const outFile = "with_soundscape.mp4";
  await input.run(
    input.ffmpegPath,
    [
      ...BASE_FFMPEG,
      "-i",
      input.sourceVideoFile,
      "-i",
      soundscapeWav,
      "-filter_complex",
      `[0:a:0]aresample=48000,aformat=channel_layouts=stereo[base];[1:a:0]aresample=48000,aformat=channel_layouts=stereo[sc];[base][sc]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[aout]`,
      "-map",
      "0:v:0",
      "-map",
      "[aout]",
      "-c:v",
      "copy",
      ...AUDIO_ENC,
      outFile,
    ],
    { cwd: input.scratchDir },
  );

  return {
    outputVideoFile: outFile,
    hasAmbience,
    actionSfxCount: actionEvents.length,
  };
}

/**
 * Renders the standalone 48kHz PCM WAV ambience stem for Finishing Pack v2.4 (`02_ambience.wav`).
 */
export async function renderAmbienceStemWav(input: {
  ambiencePreset: AmbiencePreset | undefined;
  ambienceVolumeDb: number | undefined;
  totalDurationSec: number;
  outWavPath: string;
  ffmpegPath: string;
  run: ExecStep;
}): Promise<{ hasAmbience: boolean }> {
  const preset = input.ambiencePreset ?? "none";
  if (preset === "none") return { hasAmbience: false };
  const totalDur = Math.max(0.2, Number(input.totalDurationSec.toFixed(3)));
  const volDb = Math.max(-42, Math.min(-6, input.ambienceVolumeDb ?? -26));
  const filter = `${buildAmbienceFilterExpr(preset, totalDur, "amb_raw")};[amb_raw]volume=${volDb}dB,atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[amb_out]`;
  await input.run(input.ffmpegPath, [
    ...BASE_FFMPEG,
    "-filter_complex",
    filter,
    "-map",
    "[amb_out]",
    "-c:a",
    "pcm_s16le",
    "-ar",
    "48000",
    "-ac",
    "2",
    input.outWavPath,
  ]);
  return { hasAmbience: true };
}

/**
 * Renders all per-shot timestamped action SFX cues to a 48kHz PCM WAV bus (for mixing into `03_sfx.wav`).
 */
export async function renderActionSfxBusWav(input: {
  epShots: ReadonlyArray<Shot>;
  shotWindows: ReadonlyArray<{ startSec: number; endSec: number }>;
  totalDurationSec: number;
  outWavPath: string;
  ffmpegPath: string;
  run: ExecStep;
}): Promise<{ hasActionSfx: boolean; count: number }> {
  const actionEvents: Array<{ kind: ActionSfxKind; atSec: number; volumeDb: number }> = [];
  for (let i = 0; i < input.epShots.length; i += 1) {
    const shot = input.epShots[i]!;
    const win = input.shotWindows[i];
    if (!win || !shot.actionSfxCues || shot.actionSfxCues.length === 0) continue;
    const maxOffset = Math.max(0.1, win.endSec - win.startSec - 0.1);
    for (const cue of shot.actionSfxCues) {
      actionEvents.push({
        kind: cue.kind,
        atSec: Number((win.startSec + Math.min(maxOffset, Math.max(0, cue.offsetSec))).toFixed(3)),
        volumeDb: Math.max(-30, Math.min(0, cue.volumeDb ?? -10)),
      });
    }
  }
  if (actionEvents.length === 0) return { hasActionSfx: false, count: 0 };
  const totalDur = Math.max(0.2, Number(input.totalDurationSec.toFixed(3)));
  const parts: string[] = [
    `anullsrc=r=48000:cl=stereo,atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[asfx_bed]`,
  ];
  const mixInputs: string[] = ["[asfx_bed]"];
  for (let i = 0; i < actionEvents.length; i += 1) {
    const ev = actionEvents[i]!;
    const delayMs = Math.max(0, Math.round(ev.atSec * 1000));
    parts.push(buildActionSfxFilterExpr(ev.kind, `asfx_raw_${i}`));
    parts.push(`[asfx_raw_${i}]volume=${ev.volumeDb}dB,adelay=${delayMs}|${delayMs}[asfx_${i}]`);
    mixInputs.push(`[asfx_${i}]`);
  }
  parts.push(
    `${mixInputs.join("")}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=0:normalize=0,atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[asfx_out]`,
  );
  await input.run(input.ffmpegPath, [
    ...BASE_FFMPEG,
    "-filter_complex",
    parts.join(";"),
    "-map",
    "[asfx_out]",
    "-c:a",
    "pcm_s16le",
    "-ar",
    "48000",
    "-ac",
    "2",
    input.outWavPath,
  ]);
  return { hasActionSfx: true, count: actionEvents.length };
}

