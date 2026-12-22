import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isVideoMediaPath, resolveShotTrimWindow } from "../../shared/media-selection";
import type { Shot, ShotSeamType, Take } from "../../shared/types/domain";
import { probeMedia } from "./export-segment";
import { AUDIO_ENC, BASE_FFMPEG } from "./ffmpeg-presets";
import { resolveConfinedMediaPath } from "./media-protocol";
import { resolveEffectiveAudioDurationSec } from "./stream-duration";

type ExecStep = (
  bin: string,
  args: string[],
  opts?: { cwd?: string },
) => Promise<{ stdout: string; stderr: string }>;

export type ShotAudioHandleInfo = {
  sourceAbsPath: string;
  trimInSec: number;
  trimOutSec: number;
  availPreSec: number;
  availPostSec: number;
};

/**
 * Probes real source video audio handles outside each shot's adopted trim window (`[0, trimInSec]`
 * and `[trimOutSec, rawAudioDur]`) so J/L-Cut transitions draw from REAL forward audio — NEVER
 * synthesized or backwards-reversed audio.
 */
export async function probeShotAudioHandles(params: {
  items: ReadonlyArray<{ shot: Shot; take: Take | null; speechTake: Take | null }>;
  projectDir: string;
  ffprobePath: string;
  signal?: AbortSignal;
}): Promise<Array<ShotAudioHandleInfo | null>> {
  const handles: Array<ShotAudioHandleInfo | null> = [];
  for (const item of params.items) {
    // Only enabled native video clip audio has true pre/post-trim handles; muted/image+TTS clips have no hidden handles
    if (!item.take || !isVideoMediaPath(item.take.mediaPath) || item.shot.nativeAudioEnabled === false || item.speechTake) {
      handles.push(null);
      continue;
    }
    const abs = resolveConfinedMediaPath(params.projectDir, item.take.mediaPath);
    if (!abs || !existsSync(abs)) {
      handles.push(null);
      continue;
    }
    try {
      const info = await probeMedia(abs, params.ffprobePath, params.signal);
      const hasAudio = Boolean(info.streams?.some((s) => s.codec_type === "audio"));
      const rawAudioDur = hasAudio ? resolveEffectiveAudioDurationSec(info) : null;
      if (!hasAudio || rawAudioDur === null || rawAudioDur <= 0.1) {
        handles.push(null);
        continue;
      }
      const win = resolveShotTrimWindow(item.shot);
      const availPreSec = Math.max(0, Number(Math.min(win.trimInSec, rawAudioDur).toFixed(3)));
      const availPostSec = Math.max(0, Number((rawAudioDur - win.trimOutSec).toFixed(3)));
      handles.push({
        sourceAbsPath: abs,
        trimInSec: win.trimInSec,
        trimOutSec: win.trimOutSec,
        availPreSec,
        availPostSec,
      });
    } catch {
      handles.push(null);
    }
  }
  return handles;
}

/**
 * Renders a continuous broadcast-style J/L-Cut & anti-click master audio track across all
 * shot segments while copying the already-composed video stream untouched (zero video re-encode,
 * zero A/V duration drift, zero backwards-reversed audio).
 *
 * - J-Cut (+offset): draws real pre-trim audio handle from shot `i` (or post-trim handle if trimIn=0)
 *   to enter early over shot `i-1`. If shot `i` has no real handle, clamps overlap cleanly to 0 with
 *   a 45ms constant-power crossfade so there is neither reversed audio nor a tail silence gap.
 * - L-Cut (-offset): draws real post-trim audio handle from shot `i-1` to carry past the visual cut
 *   into shot `i`. If shot `i-1` has no real post-trim handle, clamps overlap cleanly to 0 with a
 *   45ms constant-power micro-fade so there is neither reversed audio nor a cut-point silence gap.
 */
export async function applyAudioSeamStaggering(input: {
  scratchDir: string;
  stitchedVideoFile: string;
  segmentFiles: ReadonlyArray<string>;
  shotWindows: ReadonlyArray<{ startSec: number; endSec: number }>;
  jcutOffsetsSec: ReadonlyArray<number>;
  seamTypes: ReadonlyArray<ShotSeamType>;
  sourceAudioHandles?: ReadonlyArray<ShotAudioHandleInfo | null>;
  totalDurationSec: number;
  ffmpegPath: string;
  run: ExecStep;
}): Promise<string> {
  const {
    scratchDir,
    stitchedVideoFile,
    segmentFiles,
    shotWindows,
    jcutOffsetsSec,
    seamTypes,
    sourceAudioHandles = [],
    totalDurationSec,
    ffmpegPath,
    run,
  } = input;

  if (segmentFiles.length < 2) return stitchedVideoFile;

  const args: string[] = [...BASE_FFMPEG, "-i", stitchedVideoFile];
  for (const seg of segmentFiles) {
    args.push("-i", path.resolve(scratchDir, seg));
  }
  // Map extra source files only when actually needed for real pre/post handles
  const handleInputIdxByShot = new Map<number, number>();
  let nextInputIdx = segmentFiles.length + 1;

  const ensureHandleInput = (shotIdx: number, handle: ShotAudioHandleInfo): number => {
    const existing = handleInputIdxByShot.get(shotIdx);
    if (existing !== undefined) return existing;
    args.push("-i", handle.sourceAbsPath);
    handleInputIdxByShot.set(shotIdx, nextInputIdx);
    return nextInputIdx++;
  };

  // Precompute symmetric effective seam overlaps bounded by real available handles (never fabricate audio!)
  const n = segmentFiles.length;
  const effSeamJPre: number[] = Array(n - 1).fill(0);
  const effSeamJPost: number[] = Array(n - 1).fill(0);
  const effSeamL: number[] = Array(n - 1).fill(0);

  for (let s = 0; s < n - 1; s += 1) {
    const winPrev = shotWindows[s];
    const winNext = shotWindows[s + 1];
    if (!winPrev || !winNext) continue;
    const prevDur = Math.max(0.1, winPrev.endSec - winPrev.startSec);
    const nextDur = Math.max(0.1, winNext.endSec - winNext.startSec);
    const rawJcut = jcutOffsetsSec[s] ?? 0;
    const prevHandle = sourceAudioHandles[s] ?? null;
    const nextHandle = sourceAudioHandles[s + 1] ?? null;

    if (rawJcut > 0.04) {
      const wanted = Math.min(rawJcut, 0.8, prevDur * 0.35, nextDur * 0.35);
      if (nextHandle && nextHandle.availPreSec > 0.04) {
        effSeamJPre[s] = Number(Math.min(wanted, nextHandle.availPreSec).toFixed(3));
      } else if (nextHandle && nextHandle.availPostSec > 0.04) {
        effSeamJPost[s] = Number(Math.min(wanted, nextHandle.availPostSec).toFixed(3));
      }
    } else if (rawJcut < -0.04) {
      const wanted = Math.min(Math.abs(rawJcut), 0.8, prevDur * 0.35, nextDur * 0.35);
      if (prevHandle && prevHandle.availPostSec > 0.04) {
        effSeamL[s] = Number(Math.min(wanted, prevHandle.availPostSec).toFixed(3));
      }
    }
  }

  const filterChains: string[] = [];
  const mixInputs: string[] = [];
  const totalDur = Math.max(0.2, Number(totalDurationSec.toFixed(3)));

  for (let i = 0; i < n; i += 1) {
    const win = shotWindows[i];
    if (!win) continue;
    const segDur = Math.max(0.1, Number((win.endSec - win.startSec).toFixed(3)));
    const handle = sourceAudioHandles[i] ?? null;

    const inJPre = i > 0 ? (effSeamJPre[i - 1] ?? 0) : 0;
    const inJPost = i > 0 ? (effSeamJPost[i - 1] ?? 0) : 0;
    const inJTotal = inJPre + inJPost;
    const inL = i > 0 ? (effSeamL[i - 1] ?? 0) : 0;
    const outJ = i < n - 1 ? ((effSeamJPre[i] ?? 0) + (effSeamJPost[i] ?? 0)) : 0;
    const outL = i < n - 1 ? (effSeamL[i] ?? 0) : 0;
    const incomingSeam = i > 0 ? (seamTypes[i - 1] ?? "cut") : "cut";
    const outgoingSeam = i < n - 1 ? (seamTypes[i] ?? "cut") : "cut";
    const incomingRequestedJcut = i > 0 ? Math.abs(jcutOffsetsSec[i - 1] ?? 0) > 0.04 : false;
    const outgoingRequestedJcut = i < n - 1 ? Math.abs(jcutOffsetsSec[i] ?? 0) > 0.04 : false;

    const startSec = Math.max(0, Number((win.startSec - inJTotal).toFixed(3)));
    const endSec = Math.min(totalDur, Number((win.endSec + outL).toFixed(3)));
    const targetDur = Math.max(0.1, Number((endSec - startSec).toFixed(3)));

    const fadeInSec =
      inJTotal > 0
        ? Math.min(inJTotal, targetDur * 0.45)
        : inL > 0
          ? Math.min(inL, targetDur * 0.45)
          : incomingSeam === "tail_match" || incomingRequestedJcut
            ? Math.min(0.045, targetDur * 0.15)
            : Math.min(0.015, targetDur * 0.1);
    const fadeOutSec =
      outJ > 0
        ? Math.min(outJ, targetDur * 0.45)
        : outL > 0
          ? Math.min(outL, targetDur * 0.45)
          : outgoingSeam === "tail_match" || outgoingRequestedJcut
            ? Math.min(0.045, targetDur * 0.15)
            : Math.min(0.015, targetDur * 0.1);
    const fadeOutStart = Math.max(0, Number((targetDur - fadeOutSec).toFixed(3)));
    const delayMs = Math.max(0, Math.round(startSec * 1000));

    const segInputIdx = i + 1;
    const label = `sa${i}`;
    const needPostHandleSec = Number((inJPost + outL).toFixed(3));
    const safeBodyEnd = Math.max(0.08, Number((segDur - 0.02).toFixed(3)));
    const safeBodyStart = inJPre > 0 ? Math.min(0.02, segDur * 0.1) : 0;

    const concatParts: string[] = [];
    if (inJPre > 0 && handle) {
      const hIdx = ensureHandleInput(i, handle);
      const preStart = Math.max(0, Number((handle.trimInSec - inJPre).toFixed(3)));
      const preEnd = Number((handle.trimInSec + safeBodyStart).toFixed(3));
      filterChains.push(
        `[${hIdx}:a:0]aformat=sample_rates=48000:channel_layouts=stereo,atrim=${preStart.toFixed(3)}:${preEnd.toFixed(3)},asetpts=PTS-STARTPTS[pre${i}]`,
      );
      concatParts.push(`[pre${i}]`);
    }

    const bodyTrimEnd = needPostHandleSec > 0 ? safeBodyEnd : Math.min(segDur, targetDur);
    filterChains.push(
      `[${segInputIdx}:a:0]aformat=sample_rates=48000:channel_layouts=stereo,atrim=${safeBodyStart.toFixed(3)}:${bodyTrimEnd.toFixed(3)},asetpts=PTS-STARTPTS[body${i}]`,
    );
    concatParts.push(`[body${i}]`);

    if (needPostHandleSec > 0 && handle) {
      const hIdx = ensureHandleInput(i, handle);
      const postStart = Math.max(0, Number((handle.trimOutSec - 0.02).toFixed(3)));
      const postEnd = Number((handle.trimOutSec + needPostHandleSec + 0.04).toFixed(3));
      filterChains.push(
        `[${hIdx}:a:0]aformat=sample_rates=48000:channel_layouts=stereo,atrim=${postStart.toFixed(3)}:${postEnd.toFixed(3)},asetpts=PTS-STARTPTS[post${i}]`,
      );
      concatParts.push(`[post${i}]`);
    }

    const postChain =
      `atrim=0:${targetDur.toFixed(3)},asetpts=PTS-STARTPTS,` +
      `afade=t=in:st=0:d=${fadeInSec.toFixed(3)}:curve=qsin,` +
      `afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${fadeOutSec.toFixed(3)}:curve=qsin,` +
      `adelay=${delayMs}|${delayMs}[${label}]`;

    if (concatParts.length > 1) {
      filterChains.push(
        `${concatParts.join("")}concat=n=${concatParts.length}:v=0:a=1,${postChain}`,
      );
    } else {
      filterChains.push(`[body${i}]${postChain}`);
    }
    mixInputs.push(`[${label}]`);
  }

  if (mixInputs.length === 0) return stitchedVideoFile;

  const mixGraph =
    `anullsrc=r=48000:cl=stereo,atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[bed];` +
    `${filterChains.join(";")};` +
    `[bed]${mixInputs.join("")}amix=inputs=${mixInputs.length + 1}:duration=first:dropout_transition=0:normalize=0,` +
    `atrim=0:${totalDur.toFixed(3)},asetpts=PTS-STARTPTS[aout]`;

  const scriptFile = "audio_seam.filter";
  writeFileSync(path.join(scratchDir, scriptFile), mixGraph, "utf8");
  const outFile = "stitched_jcut.mp4";
  args.push(
    "-filter_complex_script",
    scriptFile,
    "-map",
    "0:v:0",
    "-map",
    "[aout]",
    "-c:v",
    "copy",
    ...AUDIO_ENC,
    "-t",
    totalDur.toFixed(3),
    outFile,
  );
  await run(ffmpegPath, args, { cwd: scratchDir });
  return outFile;
}
