import { spawn } from "node:child_process";
import { frameToTick, type FrameRate } from "../timeline";
import { checkAbort } from "./process";
import type { MediaTools } from "./types";

export interface DetectedCutSegment {
  readonly shotId: string;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly sourceInTick: number;
  readonly sourceOutTick: number;
}

export interface SceneCutDetectionResult {
  readonly cutFrames: number[];
  readonly maxFrame: number;
  readonly suggestedSegments: DetectedCutSegment[];
  readonly method: "ffmpeg-scdet";
  /** Automated cut detection always requires explicit human review before ShotGroup registration. */
  readonly requiresHumanReview: true;
}

async function runScdetStderr(
  ffmpegPath: string,
  videoPath: string,
  threshold: number,
  signal?: AbortSignal,
): Promise<string> {
  checkAbort(signal);
  // Convert to rgb24 before `select='gt(scene,...)'` + `scdet` so both chroma-only cuts and luma cuts are captured!
  const sceneRatio = Math.max(0.05, Math.min(0.8, threshold / 45)).toFixed(3);
  return await new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      "-hide_banner",
      "-nostdin",
      "-i",
      videoPath,
      "-vf",
      `scdet=threshold=${threshold},format=rgb24,select='gt(scene\\,${sceneRatio})',showinfo`,
      "-fps_mode",
      "passthrough",
      "-an",
      "-sn",
      "-dn",
      "-f",
      "null",
      "-",
    ], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const abort = () => {
      child.kill("SIGKILL");
      reject(new Error("自动切点检测已取消。"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 512_000) stderr = stderr.slice(-512_000);
    });
    child.on("error", (err) => {
      signal?.removeEventListener("abort", abort);
      reject(err);
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return;
      if (code !== 0) {
        reject(new Error(`FFmpeg scdet 切点检测失败（退出码 ${code}）。`));
        return;
      }
      resolve(stderr);
    });
  });
}

/**
 * Uses FFmpeg's `scdet` + RGB `scene` filter to detect hard visual cut points in a multi-shot source video
 * and proposes frame-accurate contiguous segments for ordered director shots.
 */
export async function detectVideoSceneCuts(
  videoPath: string,
  frameRate: FrameRate,
  durationTick: number,
  shotIds: readonly string[],
  tools: MediaTools,
  options: { threshold?: number; minSegmentFrames?: number } = {},
  signal?: AbortSignal,
): Promise<SceneCutDetectionResult> {
  if (shotIds.length < 2) {
    throw new Error("自动切点映射至少需要选择 2 个有序镜头。");
  }
  const frameTick = frameToTick(1, frameRate);
  const maxFrame = Math.floor(durationTick / frameTick);
  if (maxFrame < shotIds.length * 2) {
    throw new Error("原视频总帧数过短，不足以切分为所选镜头数。");
  }

  const threshold = options.threshold ?? 10;
  const minSegmentFrames = Math.max(2, Math.min(options.minSegmentFrames ?? 8, Math.floor(maxFrame / shotIds.length)));
  const stderr = await runScdetStderr(tools.ffmpegPath, videoPath, threshold, signal);

  const scoredCuts: { frame: number; score: number }[] = [];
  for (const match of stderr.matchAll(/lavfi\.scd\.score:\s*([0-9.]+).*?lavfi\.scd\.time:\s*([0-9.]+)/g)) {
    const score = Number.parseFloat(match[1]!);
    const sec = Number.parseFloat(match[2]!);
    if (!Number.isFinite(sec) || !Number.isFinite(score)) continue;
    const frame = Math.round((sec * frameRate.num) / frameRate.den);
    if (frame >= minSegmentFrames && frame <= maxFrame - minSegmentFrames) {
      scoredCuts.push({ frame, score });
    }
  }
  // Also collect RGB `select='gt(scene,...)',showinfo` cut timestamps (`pts_time:<sec>`).
  for (const match of stderr.matchAll(/\[Parsed_showinfo[^\]]*\].*?pts_time:\s*([0-9.]+)/g)) {
    const sec = Number.parseFloat(match[1]!);
    if (!Number.isFinite(sec)) continue;
    const frame = Math.round((sec * frameRate.num) / frameRate.den);
    if (frame >= minSegmentFrames && frame <= maxFrame - minSegmentFrames) {
      scoredCuts.push({ frame, score: threshold + 5 });
    }
  }

  // Deduplicate nearby cut frames keeping highest scdet score within minSegmentFrames window.
  scoredCuts.sort((a, b) => b.score - a.score);
  const chosen: number[] = [];
  for (const candidate of scoredCuts) {
    if (chosen.every((existing) => Math.abs(existing - candidate.frame) >= minSegmentFrames)) {
      chosen.push(candidate.frame);
    }
  }
  chosen.sort((a, b) => a - b);

  // Select up to (shotIds.length - 1) strongest interior cuts; fill any missing cuts proportionally so human review gets a complete valid table.
  const neededCuts = shotIds.length - 1;
  let activeCuts: number[];
  if (chosen.length >= neededCuts) {
    const topByScore = [...scoredCuts]
      .filter((c,i) => chosen.includes(c.frame)&&scoredCuts.findIndex(x=>x.frame===c.frame)===i)
      .slice(0, neededCuts)
      .map((c) => c.frame)
      .sort((a, b) => a - b);
    activeCuts = topByScore;
  } else {
    activeCuts = [...chosen];
    while (activeCuts.length < neededCuts) {
      // Split the largest current interval in half.
      const boundaries = [0, ...activeCuts, maxFrame];
      let bestGap = -1;
      let bestMid = 1;
      for (let i = 0; i < boundaries.length - 1; i++) {
        const gap = boundaries[i + 1]! - boundaries[i]!;
        if (gap > bestGap) {
          bestGap = gap;
          bestMid = Math.floor((boundaries[i]! + boundaries[i + 1]!) / 2);
        }
      }
      activeCuts.push(bestMid);
      activeCuts.sort((a, b) => a - b);
    }
  }

  const boundaries = [0, ...activeCuts, maxFrame];
  const suggestedSegments: DetectedCutSegment[] = shotIds.map((shotId, i) => {
    const startFrame = boundaries[i]!;
    const endFrame = boundaries[i + 1]!;
    return {
      shotId,
      startFrame,
      endFrame,
      sourceInTick: startFrame * frameTick,
      sourceOutTick: endFrame * frameTick,
    };
  });

  return {
    cutFrames: chosen,
    maxFrame,
    suggestedSegments,
    method: "ffmpeg-scdet",
    requiresHumanReview: true,
  };
}
