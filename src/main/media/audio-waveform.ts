import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AudioWaveformPeaksResult } from "../../shared/types/v22-workbench";
import { probeFfmpegStatus } from "./ffmpeg-locator";
import { resolveConfinedMediaPath } from "./media-protocol";
import { BUILTIN_MEDIA_HOST, resolveConfinedBuiltinAudioPath } from "./builtin-audio";

function resolveAudioAbsPath(projectDir: string, mediaPath: string): string | null {
  const clean = mediaPath.trim();
  if (!clean) return null;
  if (clean.startsWith(`aivora-media://${BUILTIN_MEDIA_HOST}/`)) {
    const rel = decodeURIComponent(clean.slice(`aivora-media://${BUILTIN_MEDIA_HOST}/`.length));
    return resolveConfinedBuiltinAudioPath(rel);
  }
  return resolveConfinedMediaPath(projectDir, clean);
}

/**
 * Extracts a lightweight, normalized `[0, 1]` peak amplitude envelope (`bins` samples)
 * from any confined project audio/video or built-in CC0 track via bundled FFmpeg.
 * Results are content-cached under `<projectDir>/.cache/waveforms/` so timeline redraws are instant.
 */
export async function extractAudioWaveformPeaks(input: {
  projectDir: string;
  mediaPath: string;
  bins?: number;
}): Promise<AudioWaveformPeaksResult> {
  const bins = Math.max(24, Math.min(240, Math.round(input.bins ?? 120)));
  const absPath = resolveAudioAbsPath(input.projectDir, input.mediaPath);
  if (!absPath || !existsSync(absPath)) {
    return { ok: false, peaks: [], durationSec: 0, message: "音频文件不存在或路径受限" };
  }

  const stat = statSync(absPath);
  const cacheKey = createHash("sha256")
    .update(JSON.stringify({ v: 1, absPath, size: stat.size, mtimeMs: Math.round(stat.mtimeMs), bins }))
    .digest("hex")
    .slice(0, 24);
  const cacheDir = path.join(input.projectDir, ".cache", "waveforms");
  const cacheFile = path.join(cacheDir, `wf_${cacheKey}.json`);
  if (existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as {
        peaks: number[];
        durationSec: number;
      };
      if (Array.isArray(cached.peaks) && cached.peaks.length === bins) {
        return { ok: true, peaks: cached.peaks, durationSec: cached.durationSec, cached: true };
      }
    } catch {
      // Regenerate corrupted cache
    }
  }

  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) {
    return { ok: false, peaks: [], durationSec: 0, message: ff.message };
  }

  // Decode at low 8kHz mono s16le (~16 KB/sec, ultra-fast even for 120s tracks)
  const sr = 8000;
  const maxSec = 180;
  const { execFile } = await import("node:child_process");
  const pcmBuf = await new Promise<Buffer>((resolve, reject) => {
    execFile(
      ff.ffmpegPath!,
      [
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        "-t",
        String(maxSec),
        "-i",
        absPath,
        "-vn",
        "-ac",
        "1",
        "-ar",
        String(sr),
        "-f",
        "s16le",
        "pipe:1",
      ],
      { encoding: "buffer", maxBuffer: 8 * 1024 * 1024, timeout: 15_000 },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout);
      },
    );
  }).catch(() => Buffer.alloc(0));

  const sampleCount = Math.floor(pcmBuf.length / 2);
  if (sampleCount < 16) {
    return { ok: true, peaks: Array(bins).fill(0), durationSec: 0, cached: false };
  }

  const durationSec = Number((sampleCount / sr).toFixed(2));
  const rawPeaks = new Array<number>(bins).fill(0);
  const step = sampleCount / bins;
  let globalMax = 0.001;

  for (let b = 0; b < bins; b += 1) {
    const s0 = Math.floor(b * step);
    const s1 = Math.min(sampleCount, Math.max(s0 + 1, Math.floor((b + 1) * step)));
    let sumSq = 0;
    for (let i = s0; i < s1; i += 1) {
      const sample = pcmBuf.readInt16LE(i * 2) / 32768;
      sumSq += sample * sample;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, s1 - s0));
    rawPeaks[b] = rms;
    if (rms > globalMax) globalMax = rms;
  }

  // Gentle perceptual sqrt compression so soft passages stay legible next to loud peaks
  const peaks = rawPeaks.map((v) =>
    Number(Math.min(1, Math.sqrt(Math.max(0, v / globalMax))).toFixed(3)),
  );

  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cacheFile, JSON.stringify({ peaks, durationSec }), "utf8");
  } catch {
    // Ignore cache write errors
  }

  return { ok: true, peaks, durationSec, cached: false };
}
