import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { runMediaBinary } from "./ffmpeg-locator";
import type { ProbedMediaInfo } from "./stream-duration";

const MAX_PROBE_CACHE_ENTRIES = 512;
const probeCache = new Map<string, ProbedMediaInfo>();

function buildProbeCacheKey(filePath: string): string | null {
  try {
    const resolved = path.resolve(filePath);
    const st = statSync(resolved, { bigint: true });
    if (!st.isFile()) return null;
    return `${resolved}|${st.ino}|${st.size}|${st.mtimeNs}|${st.ctimeNs}`;
  } catch {
    return null;
  }
}

export function clearProbeMediaCache(): void {
  probeCache.clear();
}

export function getProbeMediaCacheSize(): number {
  return probeCache.size;
}

/**
 * Probes media stream/format metadata with a stat-fingerprinted LRU cache
 * (`path + ino + size + mtimeNs + ctimeNs`) so repeated timeline refreshes
 * and export preflights skip redundant `ffprobe` spawns on unchanged files.
 */
export async function probeMediaCached(
  filePath: string,
  ffprobePath: string,
  signal?: AbortSignal,
): Promise<ProbedMediaInfo> {
  if (signal?.aborted) {
    throw new Error("媒体探测已取消");
  }
  const cacheKey = buildProbeCacheKey(filePath);
  if (cacheKey) {
    const hit = probeCache.get(cacheKey);
    if (hit) {
      // Refresh LRU recency
      probeCache.delete(cacheKey);
      probeCache.set(cacheKey, hit);
      return hit;
    }
  }
  const { stdout } = await runMediaBinary(
    ffprobePath,
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", path.resolve(filePath)],
    { signal },
  );
  const parsed = JSON.parse(stdout) as ProbedMediaInfo;
  if (cacheKey) {
    if (probeCache.size >= MAX_PROBE_CACHE_ENTRIES) {
      const oldestKey = probeCache.keys().next().value;
      if (oldestKey !== undefined) probeCache.delete(oldestKey);
    }
    probeCache.set(cacheKey, parsed);
  }
  return parsed;
}

/**
 * Enforces bounded file-count and total-byte caps on a rebuildable disk cache directory
 * by evicting the least-recently-modified regular files first (skipping protected paths and hidden temp files).
 */
export function pruneDirectoryCache(
  cacheDir: string,
  options: {
    maxFiles: number;
    maxBytes: number;
    protectPaths?: ReadonlySet<string>;
  },
): { removedFiles: number; freedBytes: number } {
  if (!existsSync(cacheDir)) return { removedFiles: 0, freedBytes: 0 };
  const entries: Array<{ abs: string; size: number; mtimeMs: number }> = [];
  let totalBytes = 0;

  try {
    for (const name of readdirSync(cacheDir)) {
      if (name.startsWith(".")) continue;
      const abs = path.join(cacheDir, name);
      try {
        const st = statSync(abs);
        if (!st.isFile()) continue;
        entries.push({ abs, size: st.size, mtimeMs: st.mtimeMs });
        totalBytes += st.size;
      } catch {
        // Ignore racing deletions
      }
    }
  } catch {
    return { removedFiles: 0, freedBytes: 0 };
  }

  if (entries.length <= options.maxFiles && totalBytes <= options.maxBytes) {
    return { removedFiles: 0, freedBytes: 0 };
  }

  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const protectedAbs = new Set(
    Array.from(options.protectPaths ?? [], (p) => path.resolve(p)),
  );

  let remainingFiles = entries.length;
  let removedFiles = 0;
  let freedBytes = 0;

  for (const item of entries) {
    if (remainingFiles <= options.maxFiles && totalBytes <= options.maxBytes) break;
    if (protectedAbs.has(path.resolve(item.abs))) continue;
    try {
      unlinkSync(item.abs);
      remainingFiles -= 1;
      totalBytes -= item.size;
      removedFiles += 1;
      freedBytes += item.size;
    } catch {
      // Ignore locked files on Windows
    }
  }

  return { removedFiles, freedBytes };
}
