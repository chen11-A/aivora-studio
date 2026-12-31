import { mkdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { checkAbort, publishNew, runMedia } from "./process";
import type { MediaTools } from "./types";

interface ProxyEntry {
  readonly sha256: string;
  readonly path: string;
  readonly byteLength: number;
  lastAccessedMs: number;
}

export interface LowResProxyOptions {
  readonly cacheRoot: string;
  /** Maximum total disk footprint of cached 360p proxies (defaults to 512 MiB). */
  readonly maxTotalBytes?: number;
  /** Short GOP keyframe interval for responsive timeline scrubbing (defaults to 15 frames). */
  readonly gopFrames?: number;
}

/**
 * Content-hashed (`sha256`) LRU 360p short-GOP MP4 preview proxy cache (R3 F09):
 * - Accelerates interactive scrubbing/playback without ever mutating original CAS assets.
 * - Never used for final production `exportMp4` or QC inspection (which always read original full-res CAS media).
 */
export class LowResPreviewProxyCache {
  private readonly entries = new Map<string, ProxyEntry>();
  private readonly inFlight = new Map<string, Promise<string>>();
  private totalBytes = 0;
  private readonly maxTotalBytes: number;
  private readonly gopFrames: number;

  constructor(private readonly options: LowResProxyOptions) {
    this.maxTotalBytes = Math.max(1024, options.maxTotalBytes ?? 512 * 1024 * 1024);
    this.gopFrames = Math.max(1, Math.min(60, options.gopFrames ?? 15));
  }

  get currentBytes(): number {
    return this.totalBytes;
  }

  get entryCount(): number {
    return this.entries.size;
  }

  async getOrCreateProxy(
    sourcePath: string,
    sourceSha256: string,
    tools: MediaTools,
    signal?: AbortSignal,
  ): Promise<string> {
    checkAbort(signal);
    if (!/^[a-f0-9]{64}$/.test(sourceSha256)) {
      throw new Error("预览代理需要合法的源素材 SHA-256 摘要。");
    }

    const hit = this.entries.get(sourceSha256);
    if (hit) {
      try {
        const info = await stat(hit.path);
        if (info.isFile() && info.size === hit.byteLength) {
          hit.lastAccessedMs = Date.now();
          return hit.path;
        }
      } catch {
        this.totalBytes -= hit.byteLength;
        this.entries.delete(sourceSha256);
      }
    }

    const pending = this.inFlight.get(sourceSha256);
    if (pending) return pending;

    const job = this.buildProxy(sourcePath, sourceSha256, tools, signal).finally(() => {
      this.inFlight.delete(sourceSha256);
    });
    this.inFlight.set(sourceSha256, job);
    return job;
  }

  private async buildProxy(
    sourcePath: string,
    sourceSha256: string,
    tools: MediaTools,
    signal?: AbortSignal,
  ): Promise<string> {
    await mkdir(this.options.cacheRoot, { recursive: true });
    const proxyPath = join(this.options.cacheRoot, `proxy-360p-${sourceSha256}.mp4`);

    await publishNew(proxyPath, ".mp4", signal, async (tempPath) => {
      await runMedia(tools.ffmpegPath, [
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        "-i",
        sourcePath,
        "-vf",
        "scale=-2:360:flags=fast_bilinear,format=yuv420p",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "26",
        "-g",
        String(this.gopFrames),
        "-keyint_min",
        "1",
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-movflags",
        "+faststart",
        tempPath,
      ], signal);
    });

    const info = await stat(proxyPath);
    const entry: ProxyEntry = {
      sha256: sourceSha256,
      path: proxyPath,
      byteLength: info.size,
      lastAccessedMs: Date.now(),
    };
    this.entries.set(sourceSha256, entry);
    this.totalBytes += info.size;
    await this.evictIfNeeded(sourceSha256);
    return proxyPath;
  }

  private async evictIfNeeded(protectedSha256: string): Promise<void> {
    if (this.totalBytes <= this.maxTotalBytes) return;
    const candidates = [...this.entries.values()]
      .filter((e) => e.sha256 !== protectedSha256)
      .sort((a, b) => a.lastAccessedMs - b.lastAccessedMs);
    for (const victim of candidates) {
      if (this.totalBytes <= this.maxTotalBytes) break;
      this.entries.delete(victim.sha256);
      this.totalBytes = Math.max(0, this.totalBytes - victim.byteLength);
      await unlink(victim.path).catch(() => undefined);
    }
  }

  async clear(): Promise<void> {
    const items = [...this.entries.values()];
    this.entries.clear();
    this.totalBytes = 0;
    for (const item of items) {
      await unlink(item.path).catch(() => undefined);
    }
  }
}
