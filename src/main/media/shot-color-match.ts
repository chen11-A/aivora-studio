import { existsSync } from "node:fs";
import path from "node:path";
import { probeFfmpegStatus, runMediaBinary, runMediaBinaryBuffer } from "./ffmpeg-locator";

export type FrameColorStats = {
  meanR: number;
  meanG: number;
  meanB: number;
  luma: number;
};

/**
 * Computes average RGB & luminance of a video or image frame using FFmpeg raw RGB pipe
 * (zero native image library dependencies).
 */
export async function probeFrameColorStats(absPath: string): Promise<FrameColorStats> {
  if (!existsSync(absPath)) throw new Error("媒体文件不存在，无法测量色彩均值");
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) throw new Error(ff.message);

  // Sample 1 frame downscaled to 64x36 raw rgb24
  const { stdout: buf } = await runMediaBinaryBuffer(
    ff.ffmpegPath,
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-i",
      absPath,
      "-frames:v",
      "1",
      "-vf",
      "scale=64:36,format=rgb24",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    { timeoutMs: 20_000 },
  );
  const pxCount = Math.floor(buf.length / 3);
  if (pxCount <= 0) throw new Error("未能读取有效像素数据");
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  for (let i = 0; i < pxCount * 3; i += 3) {
    rSum += buf[i]!;
    gSum += buf[i + 1]!;
    bSum += buf[i + 2]!;
  }
  const meanR = rSum / pxCount;
  const meanG = gSum / pxCount;
  const meanB = bSum / pxCount;
  return {
    meanR,
    meanG,
    meanB,
    luma: 0.2126 * meanR + 0.7152 * meanG + 0.0722 * meanB,
  };
}

/**
 * Builds bounded FFmpeg `eq` + `colorbalance` correction filter aligning target shot toward
 * the reference master shot's luminance & white balance.
 */
export function buildColorMatchFilter(source: FrameColorStats, reference: FrameColorStats): string {
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
  const brightShift = clamp((reference.luma - source.luma) / 255 * 0.45, -0.22, 0.22);
  const refNormR = reference.meanR / Math.max(1, reference.luma);
  const refNormG = reference.meanG / Math.max(1, reference.luma);
  const refNormB = reference.meanB / Math.max(1, reference.luma);
  const srcNormR = source.meanR / Math.max(1, source.luma);
  const srcNormG = source.meanG / Math.max(1, source.luma);
  const srcNormB = source.meanB / Math.max(1, source.luma);

  const rs = clamp((refNormR - srcNormR) * 0.35, -0.25, 0.25).toFixed(3);
  const gs = clamp((refNormG - srcNormG) * 0.35, -0.25, 0.25).toFixed(3);
  const bs = clamp((refNormB - srcNormB) * 0.35, -0.25, 0.25).toFixed(3);
  return `eq=brightness=${brightShift.toFixed(3)},colorbalance=rm=${rs}:gm=${gs}:bm=${bs}`;
}

export async function matchShotMediaColorToReference(params: {
  sourceAbsPath: string;
  referenceAbsPath: string;
  outputAbsPath: string;
}): Promise<{ ok: boolean; filter: string; message: string }> {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) {
    return { ok: false, filter: "", message: ff.message };
  }
  const [srcStats, refStats] = await Promise.all([
    probeFrameColorStats(params.sourceAbsPath),
    probeFrameColorStats(params.referenceAbsPath),
  ]);
  const filter = buildColorMatchFilter(srcStats, refStats);
  const isImage = /\.(png|jpe?g|webp)$/i.test(path.extname(params.sourceAbsPath));
  const args = isImage
    ? ["-hide_banner", "-nostdin", "-y", "-i", params.sourceAbsPath, "-vf", filter, params.outputAbsPath]
    : [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-i",
        params.sourceAbsPath,
        "-vf",
        filter,
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "copy",
        params.outputAbsPath,
      ];
  await runMediaBinary(ff.ffmpegPath, args, { timeoutMs: 90_000 });
  return {
    ok: true,
    filter,
    message: "已按同场主镜色彩基准完成画面校色对齐",
  };
}
