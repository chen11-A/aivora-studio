import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectRasterImageMimeFromFile } from "../providers/model-registry";
import { ProjectStore } from "../storage/project-store";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import {
  clearProbeMediaCache,
  getProbeMediaCacheSize,
  probeMediaCached,
  pruneDirectoryCache,
} from "./media-probe-cache";
import { storeCachedSegment } from "./segment-cache";

const tempDirs: string[] = [];
const openStores: ProjectStore[] = [];

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()!.closeAll();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  clearProbeMediaCache();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("v2.8.4 performance, header-only raster check, and cache lifecycle", () => {
  it("detects PNG/JPEG/WebP magic bytes via header-only read and rejects SVG/corrupt/missing paths", () => {
    const dir = makeTempDir("aivora-v284-magic-");
    const png = path.join(dir, "sample.png");
    const jpg = path.join(dir, "sample.jpg");
    const webp = path.join(dir, "sample.webp");
    const svg = path.join(dir, "sample.svg");
    const tiny = path.join(dir, "tiny.bin");

    writeFileSync(png, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]));
    writeFileSync(jpg, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]));
    writeFileSync(webp, Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(64)]));
    writeFileSync(svg, "<svg xmlns='http://www.w3.org/2000/svg'></svg>", "utf8");
    writeFileSync(tiny, Buffer.from([1, 2, 3]));

    expect(detectRasterImageMimeFromFile(png)?.mime).toBe("image/png");
    expect(detectRasterImageMimeFromFile(jpg)?.mime).toBe("image/jpeg");
    expect(detectRasterImageMimeFromFile(webp)?.mime).toBe("image/webp");
    expect(detectRasterImageMimeFromFile(svg)).toBeNull();
    expect(detectRasterImageMimeFromFile(tiny)).toBeNull();
    expect(detectRasterImageMimeFromFile(path.join(dir, "missing.png"))).toBeNull();
  });

  it("caches probeMediaCached by stat fingerprint and invalidates automatically when file changes", async () => {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) return;

    const dir = makeTempDir("aivora-v284-probe-");
    const wavPath = path.join(dir, "tone.wav");
    await runMediaBinary(ff.ffmpegPath, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
      "-c:a", "pcm_s16le", wavPath,
    ]);

    clearProbeMediaCache();
    const first = await probeMediaCached(wavPath, ff.ffprobePath);
    expect(getProbeMediaCacheSize()).toBe(1);
    expect(Number(first.format?.duration)).toBeCloseTo(1, 0);

    // Second call with invalid ffprobe binary proves the stat-keyed cache hit returned without spawning ffprobe
    const cached = await probeMediaCached(wavPath, "/nonexistent-ffprobe-binary");
    expect(cached).toBe(first);

    // Overwriting with a 2s file changes size/mtime -> cache misses and re-probes fresh duration
    await runMediaBinary(ff.ffmpegPath, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
      "-c:a", "pcm_s16le", wavPath,
    ]);
    const refreshed = await probeMediaCached(wavPath, ff.ffprobePath);
    expect(Number(refreshed.format?.duration)).toBeCloseTo(2, 0);
  });

  it("enforces bounded LRU eviction in storeCachedSegment and pruneDirectoryCache while protecting new output", () => {
    const dir = makeTempDir("aivora-v284-lru-");
    const cacheDir = path.join(dir, "segments");
    const srcA = path.join(dir, "a.mp4");
    const srcB = path.join(dir, "b.mp4");
    const srcC = path.join(dir, "c.mp4");
    writeFileSync(srcA, Buffer.alloc(1024, 1));
    writeFileSync(srcB, Buffer.alloc(1024, 2));
    writeFileSync(srcC, Buffer.alloc(1024, 3));

    const pA = storeCachedSegment(cacheDir, "k_a", srcA, { maxFiles: 2, maxBytes: 10_000 });
    utimesSync(pA, new Date(1000), new Date(1000));
    const pB = storeCachedSegment(cacheDir, "k_b", srcB, { maxFiles: 2, maxBytes: 10_000 });
    utimesSync(pB, new Date(2000), new Date(2000));
    const pC = storeCachedSegment(cacheDir, "k_c", srcC, { maxFiles: 2, maxBytes: 10_000 });

    expect(existsSync(pA)).toBe(false);
    expect(existsSync(pB)).toBe(true);
    expect(existsSync(pC)).toBe(true);

    const pruned = pruneDirectoryCache(cacheDir, {
      maxFiles: 10,
      maxBytes: 1200,
      protectPaths: new Set([pC]),
    });
    expect(pruned.removedFiles).toBe(1);
    expect(existsSync(pB)).toBe(false);
    expect(existsSync(pC)).toBe(true);
  });

  it("cleanUnreferencedAssets protects shots.preserved_native_audio_json and reclaims stale render caches", () => {
    const wsDir = makeTempDir("aivora-v284-clean-");
    const store = new ProjectStore(wsDir);
    openStores.push(store);
    const demo = store.openDemoProject();
    const shot = demo.shots[0]!;

    const pnaRel = "assets/preserved_env_only.mp4";
    const pnaAbs = path.join(demo.dirPath, pnaRel);
    writeFileSync(pnaAbs, Buffer.from("preserved-native-audio-video"));
    store.updateShot({
      projectId: demo.project.id,
      shotId: shot.id,
      nativeAudioEnabled: false,
      preservedNativeAudio: {
        mediaPath: pnaRel,
        mediaSha256: "a".repeat(64),
        sourceTakeId: "tk_deleted_v1",
        sourceVersionNumber: 1,
        trimInSec: 0,
        trimOutSec: 3,
        offsetSec: 0,
        playbackRate: 1,
        gainDb: 0,
        capturedDialogue: "",
      },
    });

    // Create stale rebuildable cache files + one orphan asset
    const orphanAbs = path.join(demo.dirPath, "assets", "orphan_tmp.png");
    const segCacheAbs = path.join(demo.dirPath, ".cache", "segments", "seg_old.mp4");
    const seamCacheAbs = path.join(demo.dirPath, ".cache", "seam-previews", "seam_old.mp4");
    const wfCacheAbs = path.join(demo.dirPath, ".cache", "waveforms", "wf_old.json");
    const abSeamAbs = path.join(demo.dirPath, "exports", ".seam-previews", "cand_old.mp4");

    mkdirSync(path.dirname(segCacheAbs), { recursive: true });
    mkdirSync(path.dirname(seamCacheAbs), { recursive: true });
    mkdirSync(path.dirname(wfCacheAbs), { recursive: true });
    mkdirSync(path.dirname(abSeamAbs), { recursive: true });

    writeFileSync(orphanAbs, Buffer.alloc(128));
    writeFileSync(segCacheAbs, Buffer.alloc(512));
    writeFileSync(seamCacheAbs, Buffer.alloc(256));
    writeFileSync(wfCacheAbs, "{}");
    writeFileSync(abSeamAbs, Buffer.alloc(256));

    const res = store.cleanUnreferencedAssets(demo.project.id);
    expect(res.removedFiles).toBe(5);
    expect(res.freedBytes).toBeGreaterThanOrEqual(512 + 256 + 2 + 256); // 128-byte asset is quarantined
    expect(existsSync(pnaAbs)).toBe(true);
    expect(existsSync(orphanAbs)).toBe(false);
    expect(existsSync(segCacheAbs)).toBe(false);
    expect(existsSync(seamCacheAbs)).toBe(false);
    expect(existsSync(wfCacheAbs)).toBe(false);
    expect(existsSync(abSeamAbs)).toBe(false);
  });
});
