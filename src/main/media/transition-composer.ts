import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { AUDIO_ENC, BASE_FFMPEG, VIDEO_ENC } from "./ffmpeg-presets";
import { probeMediaCached } from "./media-probe-cache";
import { resolveEffectiveVideoDurationSec } from "./stream-duration";

export type SeamTransitionType = "cut" | "dip_to_black" | "dissolve";

export type SeamTransitionSpec = {
  type: SeamTransitionType;
  /** Video transition duration clamped to 0.3–0.8s (Editroom/F11 spec). */
  videoDurationSec?: number;
  /** Audio fade duration for dip_to_black (60–100ms). For dissolve, audio matches videoDurationSec for 0 A/V drift. */
  audioCrossfadeMs?: number;
};

export type SeamTransitionResult = {
  cacheKey: string;
  outputPath: string;
  cached: boolean;
  type: SeamTransitionType;
  videoDurationSec: number;
  audioCrossfadeMs: number;
  /** Net timeline shortening caused by this seam (0 for dip_to_black, videoDurationSec for dissolve). */
  durationReductionSec: number;
};

export function clampSeamTransitionSpec(spec: SeamTransitionSpec): {
  type: SeamTransitionType;
  videoDurationSec: number;
  audioCrossfadeMs: number;
} {
  return {
    type: spec.type,
    videoDurationSec: Number(Math.max(0.3, Math.min(0.8, spec.videoDurationSec ?? 0.5)).toFixed(2)),
    audioCrossfadeMs: Math.round(Math.max(60, Math.min(100, spec.audioCrossfadeMs ?? 80))),
  };
}

/**
 * Standalone 2-clip transition renderer (retained for direct 2-shot seam unit tests & preview helpers).
 * Uses `probeMediaCached` to eliminate redundant `ffprobe` spawns.
 */
export async function renderLocalizedSeamTransition(input: {
  prevSegPath: string;
  nextSegPath: string;
  prevSegKey: string;
  nextSegKey: string;
  cacheDir: string;
  spec: SeamTransitionSpec;
  signal?: AbortSignal;
}): Promise<SeamTransitionResult> {
  const clamped = clampSeamTransitionSpec(input.spec);
  const cacheKey = createHash("sha256")
    .update(JSON.stringify({ v: 3, a: input.prevSegKey, b: input.nextSegKey, ...clamped }))
    .digest("hex")
    .slice(0, 24);
  mkdirSync(input.cacheDir, { recursive: true });
  const outputPath = path.join(input.cacheDir, `seam_${cacheKey}.mp4`);

  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) throw new Error(ff.message);

  const probeA = await probeMediaCached(input.prevSegPath, ff.ffprobePath, input.signal);
  const durA = Math.max(0.5, resolveEffectiveVideoDurationSec(probeA) ?? 1);
  const vDur = Number(Math.min(clamped.videoDurationSec, Math.max(0.3, durA - 0.1)).toFixed(2));
  const durationReductionSec = clamped.type === "dissolve" ? vDur : 0;

  if (existsSync(outputPath)) {
    return { cacheKey, outputPath, cached: true, ...clamped, durationReductionSec };
  }

  let filterComplex: string;
  if (clamped.type === "dip_to_black") {
    const half = Number((vDur / 2).toFixed(3));
    const fadeOutStart = Math.max(0, Number((durA - half).toFixed(3)));
    const aFade = Number((clamped.audioCrossfadeMs / 1000).toFixed(3));
    const aOutStart = Math.max(0, Number((durA - aFade).toFixed(3)));
    filterComplex = [
      `[0:v]fade=t=out:st=${fadeOutStart}:d=${half}:color=black[v0]`,
      `[1:v]fade=t=in:st=0:d=${half}:color=black[v1]`,
      `[0:a]afade=t=out:st=${aOutStart}:d=${aFade}[a0]`,
      `[1:a]afade=t=in:st=0:d=${aFade}[a1]`,
      `[v0][a0][v1][a1]concat=n=2:v=1:a=1[vout][aout]`,
    ].join(";");
  } else {
    const offset = Math.max(0.05, Number((durA - vDur).toFixed(3)));
    filterComplex =
      `[0:v][1:v]xfade=transition=fade:duration=${vDur.toFixed(2)}:offset=${offset.toFixed(3)},format=yuv420p[vout];` +
      `[0:a][1:a]acrossfade=d=${vDur.toFixed(2)}:c1=tri:c2=tri[aout]`;
  }

  const tmpOut = path.join(input.cacheDir, `.seam_${cacheKey}_${Date.now()}.mp4`);
  try {
    await runMediaBinary(
      ff.ffmpegPath,
      [
        ...BASE_FFMPEG,
        "-i",
        input.prevSegPath,
        "-i",
        input.nextSegPath,
        "-filter_complex",
        filterComplex,
        "-map",
        "[vout]",
        "-map",
        "[aout]",
        ...VIDEO_ENC,
        ...AUDIO_ENC,
        tmpOut,
      ],
      { signal: input.signal, timeoutMs: Math.max(180_000, Math.round((durA + 20) * 12_000)) },
    );
    renameSync(tmpOut, outputPath);
  } catch (err) {
    try {
      if (existsSync(tmpOut)) rmSync(tmpOut, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }

  return { cacheKey, outputPath, cached: false, ...clamped, durationReductionSec };
}

async function renderBodySliceCached(params: {
  ffmpegPath: string;
  segAbsPath: string;
  segKey: string;
  startSec: number;
  bodyDurSec: number;
  cacheDir: string;
  signal?: AbortSignal;
}): Promise<{ outputPath: string; cached: boolean }> {
  const key = createHash("sha256")
    .update(JSON.stringify({ v: 1, seg: params.segKey, s: params.startSec, d: params.bodyDurSec }))
    .digest("hex")
    .slice(0, 24);
  const outputPath = path.join(params.cacheDir, `body_${key}.mp4`);
  if (existsSync(outputPath)) return { outputPath, cached: true };

  const tmpOut = path.join(params.cacheDir, `.body_${key}_${Date.now()}.mp4`);
  const s = params.startSec.toFixed(3);
  const d = params.bodyDurSec.toFixed(3);
  const fc =
    `[0:v]trim=start=${s}:duration=${d},setpts=PTS-STARTPTS,format=yuv420p[vout];` +
    `[0:a]atrim=start=${s}:duration=${d},asetpts=PTS-STARTPTS[aout]`;
  try {
    await runMediaBinary(
      params.ffmpegPath,
      [...BASE_FFMPEG, "-i", params.segAbsPath, "-filter_complex", fc, "-map", "[vout]", "-map", "[aout]", ...VIDEO_ENC, ...AUDIO_ENC, tmpOut],
      { signal: params.signal },
    );
    renameSync(tmpOut, outputPath);
  } catch (err) {
    rmSync(tmpOut, { force: true });
    throw err;
  }
  return { outputPath, cached: false };
}

async function renderOverlapClipCached(params: {
  ffmpegPath: string;
  prevAbs: string;
  nextAbs: string;
  prevKey: string;
  nextKey: string;
  prevDurSec: number;
  tailLenSec: number;
  headLenSec: number;
  type: "dissolve" | "dip_to_black";
  audioCrossfadeMs: number;
  cacheDir: string;
  signal?: AbortSignal;
}): Promise<{ outputPath: string; cached: boolean }> {
  const key = createHash("sha256")
    .update(
      JSON.stringify({
        v: 1,
        a: params.prevKey,
        b: params.nextKey,
        pd: params.prevDurSec,
        tl: params.tailLenSec,
        hl: params.headLenSec,
        t: params.type,
        af: params.audioCrossfadeMs,
      }),
    )
    .digest("hex")
    .slice(0, 24);
  const outputPath = path.join(params.cacheDir, `ovlp_${key}.mp4`);
  if (existsSync(outputPath)) return { outputPath, cached: true };

  const tailStart = Math.max(0, Number((params.prevDurSec - params.tailLenSec).toFixed(3)));
  const tl = params.tailLenSec.toFixed(3);
  const hl = params.headLenSec.toFixed(3);
  let fc: string;
  if (params.type === "dip_to_black") {
    const aFade = Math.min(params.tailLenSec, Number((params.audioCrossfadeMs / 1000).toFixed(3)));
    const aOutStart = Math.max(0, Number((params.tailLenSec - aFade).toFixed(3)));
    fc = [
      `[0:v]trim=start=${tailStart}:duration=${tl},setpts=PTS-STARTPTS,fade=t=out:st=0:d=${tl}:color=black,format=yuv420p[v0]`,
      `[1:v]trim=start=0:duration=${hl},setpts=PTS-STARTPTS,fade=t=in:st=0:d=${hl}:color=black,format=yuv420p[v1]`,
      `[0:a]atrim=start=${tailStart}:duration=${tl},asetpts=PTS-STARTPTS,afade=t=out:st=${aOutStart}:d=${aFade.toFixed(3)}[a0]`,
      `[1:a]atrim=start=0:duration=${hl},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${aFade.toFixed(3)}[a1]`,
      `[v0][a0][v1][a1]concat=n=2:v=1:a=1[vout][aout]`,
    ].join(";");
  } else {
    fc = [
      `[0:v]trim=start=${tailStart}:duration=${tl},setpts=PTS-STARTPTS[v0]`,
      `[1:v]trim=start=0:duration=${hl},setpts=PTS-STARTPTS[v1]`,
      `[v0][v1]xfade=transition=fade:duration=${tl}:offset=0,format=yuv420p[vout]`,
      `[0:a]atrim=start=${tailStart}:duration=${tl},asetpts=PTS-STARTPTS[a0]`,
      `[1:a]atrim=start=0:duration=${hl},asetpts=PTS-STARTPTS[a1]`,
      `[a0][a1]acrossfade=d=${tl}:c1=tri:c2=tri[aout]`,
    ].join(";");
  }

  const tmpOut = path.join(params.cacheDir, `.ovlp_${key}_${Date.now()}.mp4`);
  try {
    await runMediaBinary(
      params.ffmpegPath,
      [...BASE_FFMPEG, "-i", params.prevAbs, "-i", params.nextAbs, "-filter_complex", fc, "-map", "[vout]", "-map", "[aout]", ...VIDEO_ENC, ...AUDIO_ENC, tmpOut],
      { signal: params.signal },
    );
    renameSync(tmpOut, outputPath);
  } catch (err) {
    rmSync(tmpOut, { force: true });
    throw err;
  }
  return { outputPath, cached: false };
}

/**
 * M2 O(N) Frame-Accurate 3-Part Localized Transition Composer:
 * Replaces the O(N^2) cumulative prefix re-encode loop (`curPath = res.outputPath`) with:
 * 1. Untouched segments (`leftOverlap === 0 && rightOverlap === 0`): passed straight to `concat -c copy` (0 re-encodes).
 * 2. Touched segment bodies `[leftOverlap, dur - rightOverlap]`: sliced cleanly ONCE into content-addressed `body_<key>.mp4` (IDR-aligned, 1st-gen quality).
 * 3. Localized seam overlaps (`0.3s–0.8s` `[A_tail + B_head]`): rendered ONCE into content-addressed `ovlp_<key>.mp4`.
 * Complexity is strictly O(N) on initial render and O(1) on single-shot incremental re-export!
 */
export async function composeSegmentsWithTransitions(input: {
  scratchDir: string;
  segmentFiles: string[];
  segmentCacheKeys: string[];
  segmentDurations: number[];
  seamTransitions?: Record<number, SeamTransitionSpec>;
  cacheDir: string;
  signal?: AbortSignal;
}): Promise<{
  concatFiles: string[];
  exemptBlackIntervals: Array<{ start: number; end: number }>;
  totalReductionSec: number;
  perSeamReductionSec: number[];
  bodyReencodeCount?: number;
  overlapEncodeCount?: number;
}> {
  const { scratchDir, segmentFiles, segmentCacheKeys, segmentDurations, seamTransitions, cacheDir, signal } = input;
  const n = segmentFiles.length;
  const perSeamReductionSec = new Array<number>(Math.max(0, n - 1)).fill(0);
  if (!seamTransitions || Object.keys(seamTransitions).length === 0 || n < 2) {
    return { concatFiles: segmentFiles, exemptBlackIntervals: [], totalReductionSec: 0, perSeamReductionSec, bodyReencodeCount: 0, overlapEncodeCount: 0 };
  }

  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) throw new Error(ff.message);
  mkdirSync(cacheDir, { recursive: true });

  const segAbs = segmentFiles.map((f) => path.resolve(scratchDir, f));
  const probedDurs: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const info = await probeMediaCached(segAbs[i]!, ff.ffprobePath, signal);
    probedDurs.push(Math.max(0.4, resolveEffectiveVideoDurationSec(info) ?? segmentDurations[i] ?? 1));
  }

  const leftOverlap = new Array<number>(n).fill(0);
  const rightOverlap = new Array<number>(n).fill(0);
  const activeSeams = new Map<number, { type: "dissolve" | "dip_to_black"; vDur: number; halfOrFull: number; audioCrossfadeMs: number }>();
  const exemptBlackIntervals: Array<{ start: number; end: number }> = [];
  let totalReductionSec = 0;
  let curTimelineSec = probedDurs[0]!;

  for (let i = 0; i < n - 1; i += 1) {
    const spec = seamTransitions[i];
    const nextDur = probedDurs[i + 1]!;
    if (!spec || spec.type === "cut") {
      curTimelineSec += nextDur;
      continue;
    }
    const clamped = clampSeamTransitionSpec(spec);
    const availPrev = Math.max(0.15, probedDurs[i]! - leftOverlap[i]! - 0.08);
    const availNext = Math.max(0.15, nextDur - 0.08);
    if (clamped.type === "dip_to_black") {
      const maxVDur = Number((Math.min(availPrev, availNext) * 2).toFixed(2));
      const vDur = Number(Math.min(clamped.videoDurationSec, Math.max(0.3, maxVDur)).toFixed(2));
      const half = Number((vDur / 2).toFixed(3));
      rightOverlap[i] = half;
      leftOverlap[i + 1] = half;
      activeSeams.set(i, { type: "dip_to_black", vDur, halfOrFull: half, audioCrossfadeMs: clamped.audioCrossfadeMs });
      exemptBlackIntervals.push({
        start: Math.max(0, Number((curTimelineSec - half - 0.1).toFixed(3))),
        end: Number((curTimelineSec + half + 0.1).toFixed(3)),
      });
      curTimelineSec += nextDur;
    } else {
      const vDur = Number(Math.min(clamped.videoDurationSec, Math.max(0.3, Math.min(availPrev, availNext))).toFixed(2));
      rightOverlap[i] = vDur;
      leftOverlap[i + 1] = vDur;
      activeSeams.set(i, { type: "dissolve", vDur, halfOrFull: vDur, audioCrossfadeMs: clamped.audioCrossfadeMs });
      perSeamReductionSec[i] = vDur;
      totalReductionSec = Number((totalReductionSec + vDur).toFixed(3));
      curTimelineSec = Math.max(0.1, curTimelineSec + nextDur - vDur);
    }
  }

  if (activeSeams.size === 0) {
    return { concatFiles: segmentFiles, exemptBlackIntervals: [], totalReductionSec: 0, perSeamReductionSec, bodyReencodeCount: 0, overlapEncodeCount: 0 };
  }

  const concatFiles: string[] = [];
  let bodyReencodeCount = 0;
  let overlapEncodeCount = 0;

  for (let i = 0; i < n; i += 1) {
    const lTrim = leftOverlap[i]!;
    const rTrim = rightOverlap[i]!;
    if (lTrim === 0 && rTrim === 0) {
      concatFiles.push(segAbs[i]!);
    } else {
      const bodyDur = Number((probedDurs[i]! - lTrim - rTrim).toFixed(3));
      if (bodyDur >= 0.04) {
        const bodyRes = await renderBodySliceCached({
          ffmpegPath: ff.ffmpegPath,
          segAbsPath: segAbs[i]!,
          segKey: segmentCacheKeys[i]!,
          startSec: lTrim,
          bodyDurSec: bodyDur,
          cacheDir,
          signal,
        });
        if (!bodyRes.cached) bodyReencodeCount += 1;
        concatFiles.push(bodyRes.outputPath);
      }
    }

    const seam = activeSeams.get(i);
    if (seam) {
      const ovRes = await renderOverlapClipCached({
        ffmpegPath: ff.ffmpegPath,
        prevAbs: segAbs[i]!,
        nextAbs: segAbs[i + 1]!,
        prevKey: segmentCacheKeys[i]!,
        nextKey: segmentCacheKeys[i + 1]!,
        prevDurSec: probedDurs[i]!,
        tailLenSec: seam.halfOrFull,
        headLenSec: seam.halfOrFull,
        type: seam.type,
        audioCrossfadeMs: seam.audioCrossfadeMs,
        cacheDir,
        signal,
      });
      if (!ovRes.cached) overlapEncodeCount += 1;
      concatFiles.push(ovRes.outputPath);
    }
  }

  return {
    concatFiles,
    exemptBlackIntervals,
    totalReductionSec,
    perSeamReductionSec,
    bodyReencodeCount,
    overlapEncodeCount,
  };
}
