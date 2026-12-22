import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { AUDIO_ENC, BASE_FFMPEG, VIDEO_ENC } from "./ffmpeg-presets";
import { getOrCreateMediaFilmstrip } from "./thumbnail-sprites";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("M5 FFmpeg filmstrip sprite generator & stat-fingerprinted disk cache", () => {
  it("generates a real multi-tile filmstrip sprite under .cache/filmstrips/ and hits disk cache on repeat requests", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath).toBeTruthy();

    const projectDir = mkdtempSync(path.join(tmpdir(), "aivora-m5-filmstrip-"));
    tempDirs.push(projectDir);
    mkdirSync(path.join(projectDir, "assets"), { recursive: true });
    const clipAbs = path.join(projectDir, "assets", "clip.mp4");

    await runMediaBinary(ff.ffmpegPath!, [
      ...BASE_FFMPEG,
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x180:rate=30:duration=2.0",
      "-f",
      "lavfi",
      "-i",
      "anullsrc=r=48000:cl=stereo:d=2.0",
      ...VIDEO_ENC,
      ...AUDIO_ENC,
      clipAbs,
    ]);

    const first = await getOrCreateMediaFilmstrip({
      projectDir,
      mediaPath: "assets/clip.mp4",
      tileCount: 4,
      trimInSec: 0.2,
      trimOutSec: 1.8,
    });
    expect(first.ok).toBe(true);
    expect(first.cached).toBe(false);
    expect(first.tileCount).toBe(4);
    expect(first.spriteMediaPath).toMatch(/^\.cache\/filmstrips\/fs_[0-9a-f]{16}_4\.(webp|jpg)$/);
    expect(existsSync(path.join(projectDir, first.spriteMediaPath!))).toBe(true);

    const second = await getOrCreateMediaFilmstrip({
      projectDir,
      mediaPath: "assets/clip.mp4",
      tileCount: 4,
      trimInSec: 0.2,
      trimOutSec: 1.8,
    });
    expect(second.ok).toBe(true);
    expect(second.cached).toBe(true);
    expect(second.spriteMediaPath).toBe(first.spriteMediaPath);
  }, 25_000);
});
