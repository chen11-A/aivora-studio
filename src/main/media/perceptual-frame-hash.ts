import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { probeFfmpegStatus } from "./ffmpeg-locator";

export type PerceptualFrameSignature = {
  /** 16-char lowercase hex encoding of 64-bit horizontal gradient difference hash (`dHash`). */
  dHashHex: string;
  /** Mean `[R, G, B]` in `0..255` over a `16x16` downsampled grid for color-cast detection. */
  meanRgb: [number, number, number];
};

function runRawFrameBytes(
  ffmpegPath: string,
  args: string[],
  expectedBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("FFmpeg raw frame signature timed out"));
    }, 15_000);

    const onAbort = () => {
      clearTimeout(timer);
      child.kill("SIGKILL");
      reject(new Error("Perceptual frame signature aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.on("data", (c: Buffer) => errChunks.push(c));
    child.on("error", (err) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const out = Buffer.concat(chunks);
      if (code !== 0 || out.length < expectedBytes) {
        reject(
          new Error(
            `FFmpeg raw frame extract failed (code=${code}, bytes=${out.length}/${expectedBytes}): ${Buffer.concat(errChunks).toString("utf8").slice(-240)}`,
          ),
        );
        return;
      }
      resolve(out.subarray(0, expectedBytes));
    });
  });
}

export function computeDHashHexFromGray9x8(gray72: Buffer): string {
  if (gray72.length < 72) throw new Error("Expected 9x8 (72-byte) grayscale buffer for dHash");
  let bits = 0n;
  for (let y = 0; y < 8; y += 1) {
    const rowOffset = y * 9;
    for (let x = 0; x < 8; x += 1) {
      bits = (bits << 1n) | (gray72[rowOffset + x]! > gray72[rowOffset + x + 1]! ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, "0");
}

export function computeMeanRgbFromRgb16x16(rgb768: Buffer): [number, number, number] {
  if (rgb768.length < 768) throw new Error("Expected 16x16x3 (768-byte) rgb24 buffer");
  let r = 0;
  let g = 0;
  let b = 0;
  const pixels = 256;
  for (let i = 0; i < pixels * 3; i += 3) {
    r += rgb768[i]!;
    g += rgb768[i + 1]!;
    b += rgb768[i + 2]!;
  }
  return [
    Number((r / pixels).toFixed(1)),
    Number((g / pixels).toFixed(1)),
    Number((b / pixels).toFixed(1)),
  ];
}

export function hammingDistanceHex64(hexA: string, hexB: string): number {
  const cleanA = hexA.trim().toLowerCase();
  const cleanB = hexB.trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(cleanA) || !/^[0-9a-f]{16}$/.test(cleanB)) return 64;
  let xor = BigInt(`0x${cleanA}`) ^ BigInt(`0x${cleanB}`);
  let dist = 0;
  while (xor > 0n) {
    dist += Number(xor & 1n);
    xor >>= 1n;
  }
  return dist;
}

export function dHashSimilarityPct(hexA: string, hexB: string): number {
  const dist = hammingDistanceHex64(hexA, hexB);
  return Math.max(0, Math.min(100, Math.round(((64 - dist) / 64) * 100)));
}

/**
 * Normalized Euclidean RGB shift score in `[0, 1]` (`0` = identical color balance, `1` = black-to-white opposite).
 */
export function computeColorShiftScore(
  rgbA: readonly [number, number, number],
  rgbB: readonly [number, number, number],
): number {
  const dr = rgbA[0] - rgbB[0];
  const dg = rgbA[1] - rgbB[1];
  const db = rgbA[2] - rgbB[2];
  const maxDist = Math.sqrt(255 * 255 * 3);
  return Number(Math.min(1, Math.sqrt(dr * dr + dg * dg + db * db) / maxDist).toFixed(3));
}

/**
 * Zero-cost local FFmpeg perceptual signature (`dHash` + `meanRgb`) for any image or video frame.
 */
export async function computeMediaPerceptualSignature(
  mediaAbsPath: string,
  opts?: { seekSec?: number; signal?: AbortSignal },
): Promise<PerceptualFrameSignature> {
  if (!existsSync(mediaAbsPath)) {
    throw new Error(`媒体文件不存在：${mediaAbsPath}`);
  }
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) {
    throw new Error(ff.message || "FFmpeg 不可用");
  }
  const seekArgs =
    opts?.seekSec !== undefined && Number.isFinite(opts.seekSec) && opts.seekSec > 0
      ? ["-ss", opts.seekSec.toFixed(3)]
      : [];

  const [gray72, rgb768] = await Promise.all([
    runRawFrameBytes(
      ff.ffmpegPath,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        ...seekArgs,
        "-i",
        mediaAbsPath,
        "-frames:v",
        "1",
        "-vf",
        "scale=9:8:flags=area,format=gray",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      72,
      opts?.signal,
    ),
    runRawFrameBytes(
      ff.ffmpegPath,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        ...seekArgs,
        "-i",
        mediaAbsPath,
        "-frames:v",
        "1",
        "-vf",
        "scale=16:16:flags=area,format=rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      768,
      opts?.signal,
    ),
  ]);

  return {
    dHashHex: computeDHashHexFromGray9x8(gray72),
    meanRgb: computeMeanRgbFromRgb16x16(rgb768),
  };
}
