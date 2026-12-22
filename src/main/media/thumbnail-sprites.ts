import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { isSvgPlaceholderPath, isVideoMediaPath } from "../../shared/media-selection";
import type { MediaFilmstripResult } from "../../shared/types/v3-ipc";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { BASE_FFMPEG } from "./ffmpeg-presets";
import { probeMediaCached, pruneDirectoryCache } from "./media-probe-cache";
import { resolveConfinedMediaPath } from "./media-protocol";
import { resolveEffectiveVideoDurationSec } from "./stream-duration";

const FILMSTRIP_MAX_FILES = 180;
const FILMSTRIP_MAX_BYTES = 48 * 1024 * 1024;
const inFlightFilmstrips = new Map<string, Promise<MediaFilmstripResult>>();

/**
 * Generates and caches horizontal N-tile WebP/JPEG filmstrip sprites under `<projectDir>/.cache/filmstrips/`
 * (served with `Cache-Control: public, max-age=31536000, immutable` by `aivora-media://`) for fast NLE timeline rendering.
 */
export async function getOrCreateMediaFilmstrip(params: {
  projectDir: string;
  mediaPath: string;
  tileCount?: number;
  trimInSec?: number;
  trimOutSec?: number;
}): Promise<MediaFilmstripResult> {
  const { projectDir, mediaPath } = params;
  if (!mediaPath || isSvgPlaceholderPath(mediaPath) || mediaPath.startsWith("data:")) {
    return {
      ok: false,
      spriteMediaPath: null,
      tileCount: 0,
      message: "SVG 占位符或内联数据无需生成胶片雪碧图",
    };
  }

  const absPath = resolveConfinedMediaPath(projectDir, mediaPath);
  if (!absPath || !existsSync(absPath)) {
    return {
      ok: false,
      spriteMediaPath: null,
      tileCount: 0,
      message: "源媒体文件不存在或超出工程目录",
    };
  }

  const isVideo = isVideoMediaPath(mediaPath);
  const requestedTiles = isVideo ? Math.max(2, Math.min(8, Math.round(params.tileCount ?? 5))) : 1;
  const trimIn = Math.max(0, Number((params.trimInSec ?? 0).toFixed(2)));
  const trimOut = Math.max(0, Number((params.trimOutSec ?? 0).toFixed(2)));

  let st;
  try {
    st = statSync(absPath);
  } catch {
    return { ok: false, spriteMediaPath: null, tileCount: 0, message: "无法读取源媒体状态" };
  }

  const keyDigest = createHash("sha256")
    .update(`${mediaPath}|${st.size}|${Math.round(st.mtimeMs)}|${requestedTiles}|${trimIn}|${trimOut}`)
    .digest("hex")
    .slice(0, 16);

  const cacheDir = path.join(projectDir, ".cache", "filmstrips");
  mkdirSync(cacheDir, { recursive: true });

  const webpName = `fs_${keyDigest}_${requestedTiles}.webp`;
  const jpgName = `fs_${keyDigest}_${requestedTiles}.jpg`;
  const webpAbs = path.join(cacheDir, webpName);
  const jpgAbs = path.join(cacheDir, jpgName);

  if (existsSync(webpAbs)) {
    return {
      ok: true,
      cached: true,
      spriteMediaPath: `.cache/filmstrips/${webpName}`,
      tileCount: requestedTiles,
      message: "命中胶片雪碧图缓存",
    };
  }
  if (existsSync(jpgAbs)) {
    return {
      ok: true,
      cached: true,
      spriteMediaPath: `.cache/filmstrips/${jpgName}`,
      tileCount: requestedTiles,
      message: "命中胶片雪碧图缓存",
    };
  }

  const inflightKey = `${projectDir}|${keyDigest}`;
  const existing = inFlightFilmstrips.get(inflightKey);
  if (existing) return existing;

  const task = (async (): Promise<MediaFilmstripResult> => {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
      return {
        ok: false,
        spriteMediaPath: null,
        tileCount: 0,
        message: "FFmpeg 未就绪，跳过胶片缩略图生成",
      };
    }

    let vf: string;
    const seekArgs: string[] = [];
    if (!isVideo) {
      vf = "scale=240:135:force_original_aspect_ratio=increase,crop=240:135";
    } else {
      let totalDur = 4;
      try {
        const probed = await probeMediaCached(absPath, ff.ffprobePath);
        const eff = resolveEffectiveVideoDurationSec(probed);
        if (eff && eff > 0.1) totalDur = eff;
      } catch {
        // Fallback to default span
      }
      const startSec = Math.min(Math.max(0, totalDur - 0.2), trimIn);
      const endSec = trimOut > startSec + 0.2 ? Math.min(totalDur, trimOut) : totalDur;
      const spanSec = Math.max(0.25, endSec - startSec);
      if (startSec > 0.05) {
        seekArgs.push("-ss", startSec.toFixed(2));
      }
      const sampleFps = Number((requestedTiles / spanSec).toFixed(4));
      vf = `fps=${Math.max(0.1, sampleFps)},scale=160:90:force_original_aspect_ratio=increase,crop=160:90,tile=${requestedTiles}x1`;
    }

    let outName = webpName;
    let outAbs = webpAbs;
    try {
      await runMediaBinary(ff.ffmpegPath, [
        ...BASE_FFMPEG,
        ...seekArgs,
        "-i",
        absPath,
        "-vf",
        vf,
        "-frames:v",
        "1",
        "-c:v",
        "libwebp",
        "-quality",
        "72",
        outAbs,
      ]);
    } catch {
      outName = jpgName;
      outAbs = jpgAbs;
      try {
        await runMediaBinary(ff.ffmpegPath, [
          ...BASE_FFMPEG,
          ...seekArgs,
          "-i",
          absPath,
          "-vf",
          vf,
          "-frames:v",
          "1",
          "-q:v",
          "5",
          outAbs,
        ]);
      } catch (err) {
        return {
          ok: false,
          spriteMediaPath: null,
          tileCount: 0,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    pruneDirectoryCache(cacheDir, {
      maxFiles: FILMSTRIP_MAX_FILES,
      maxBytes: FILMSTRIP_MAX_BYTES,
      protectPaths: new Set([outAbs]),
    });

    return {
      ok: true,
      cached: false,
      spriteMediaPath: `.cache/filmstrips/${outName}`,
      tileCount: requestedTiles,
      message: "已生成胶片雪碧图",
    };
  })();

  inFlightFilmstrips.set(inflightKey, task);
  try {
    return await task;
  } finally {
    inFlightFilmstrips.delete(inflightKey);
  }
}
