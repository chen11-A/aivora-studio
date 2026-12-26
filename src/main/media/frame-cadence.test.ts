import { mkdirSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendCinematicVideoFilters, buildFrameCadenceFilter } from "./cinematic-fx";
import { ShotSchema, TakeSchema } from "../../shared/types/domain";
import { probeMedia, renderShotSegment } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary, runMediaBinaryBuffer } from "./ffmpeg-locator";
import { computeSegmentCacheKey, type SegmentCacheKeyInput } from "./segment-cache";
import { resolveEffectiveAudioDurationSec, resolveEffectiveVideoDurationSec } from "./stream-duration";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Stop-motion cadence", () => {
  it("builds deterministic stop-motion cadence filters, invalidates segment cache keys, and renders playable audio-synced MP4 via FFmpeg", async () => {
    expect(buildFrameCadenceFilter("native")).toBeNull();
    expect(buildFrameCadenceFilter("stop_motion_12fps")).toBe("fps=12:round=up,fps=30");
    expect(buildFrameCadenceFilter("stop_motion_8fps")).toBe("fps=8:round=up,fps=30");
    expect(appendCinematicVideoFilters("scale=640:360", { aspectRatio: "16:9", frameCadence: "stop_motion_12fps" })).toBe(
      "scale=640:360,fps=12:round=up,fps=30,format=yuv420p",
    );

    const baseKey: SegmentCacheKeyInput = {
      sourceSha256: "sha_demo",
      trimInSec: 0,
      trimOutSec: 2,
      effectiveDurationSec: 2,
      aspectRatio: "16:9",
      fps: "30",
      cameraMove: "固定",
      speechSha256: null,
      audioContract: "native_audio",
      subtitleText: "",
      subtitleStyle: "seg-v3",
    };
    const kNative = computeSegmentCacheKey({ ...baseKey, frameCadence: "native" });
    const k12 = computeSegmentCacheKey({ ...baseKey, frameCadence: "stop_motion_12fps" });
    const k8 = computeSegmentCacheKey({ ...baseKey, frameCadence: "stop_motion_8fps" });
    expect(k12).not.toBe(kNative);
    expect(k8).not.toBe(k12);

    const ffmpeg = await probeFfmpegStatus();
    if (!ffmpeg.available || !ffmpeg.ffmpegPath || !ffmpeg.ffprobePath) throw new Error("FFmpeg required");

    const workDir = mkdtempSync(path.join(tmpdir(), "aivora-cadence-ffmpeg-"));
    tempDirs.push(workDir);
    const out12 = path.join(workDir, "stop_12fps.mp4");
    const out8 = path.join(workDir, "stop_8fps.mp4");

    for (const [cadence, outPath] of [
      ["stop_motion_12fps", out12],
      ["stop_motion_8fps", out8],
    ] as const) {
      const vf = appendCinematicVideoFilters("scale=320:180,fps=30,format=yuv420p", {
        aspectRatio: "16:9",
        frameCadence: cadence,
      });
      await runMediaBinary(ffmpeg.ffmpegPath, [
        "-y",
        "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
        "-vf", vf,
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-ar", "48000", "-ac", "2",
        "-shortest",
        outPath,
      ]);
      const { stdout } = await runMediaBinary(ffmpeg.ffmpegPath, ["-f","lavfi","-i","testsrc2=size=320x180:rate=30:duration=2","-vf",vf,"-f","framemd5","-"]);
      const frames = stdout.split("\n").filter(line => line.startsWith("0,")).map(line => line.split(",").at(-1));
      expect(frames).toHaveLength(60);
      expect(new Set(frames).size).toBe(cadence === "stop_motion_12fps" ? 24 : 16);
      expect(existsSync(outPath)).toBe(true);
      const probed = await probeMedia(outPath, ffmpeg.ffprobePath);
      const vDur = resolveEffectiveVideoDurationSec(probed) ?? 0;
      const aDur = resolveEffectiveAudioDurationSec(probed) ?? 0;
      expect(vDur).toBeGreaterThan(1.85);
      expect(vDur).toBeLessThan(2.15);
      expect(Math.abs(vDur - aDur)).toBeLessThan(0.15);
    }
  });
});

it("keeps the last partial beat and separates warm segment caches", async () => {
  const { ffmpegPath, ffprobePath } = await probeFfmpegStatus();
  if (!ffmpegPath || !ffprobePath) throw new Error("FFmpeg required");
  const dir = mkdtempSync(path.join(tmpdir(), "cadence-segment-"));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, "assets"));
  await runMediaBinary(ffmpegPath, [
    "-v", "error", "-f", "lavfi", "-i", "color=black:s=640x360:r=30:d=2,drawbox=x=120:y=0:w=20:h=360:c=white:t=fill,crop=480:270:x='2*n':y=0",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
    "-pix_fmt", "yuv420p", path.join(dir, "assets/bar.mp4"),
  ]);
  const now = new Date().toISOString();
  const take = TakeSchema.parse({ id: "v", shotId: "s", kind: "video", versionNumber: 1, createdAt: now,
    durationSec: 2, mediaPath: "assets/bar.mp4", isSelected: true, hasAudio: true });
  const hits: boolean[] = [];
  for (const frameCadence of ["native", "stop_motion_8fps", "stop_motion_12fps", "stop_motion_8fps"] as const) {
    const shot = ShotSchema.parse({ id: "s", sceneId: "scene", episodeId: "ep", orderIndex: 1,
      title: "标尺", updatedAt: now, durationSec: 1.03, trimOutSec: 1.03, selectedVideoTakeId: "v", frameCadence });
    const segment = await renderShotSegment({ dir, index: 0, shot, take, speechTake: null, projectDir: dir,
      aspectRatio: "16:9", ffmpegPath, ffprobePath, onCacheResult: event => hits.push(event.cached) });
    const file = path.join(dir, segment);
    const { stdout } = await runMediaBinaryBuffer(ffmpegPath, ["-v", "error", "-i", file,
      "-vf", "crop=1920:2:0:540,format=gray", "-f", "rawvideo", "-"]);
    expect(stdout.length).toBe(31 * 3840);
    const marks = Array.from({ length: 31 }, (_, i) =>
      Math.round(stdout.subarray(i * 3840, i * 3840 + 1920).findIndex(x => x > 128) / 8));
    const info = await probeMedia(file, ffprobePath);
    expect(resolveEffectiveAudioDurationSec(info)).toBeCloseTo(1.03, 1);
    expect(new Set(marks).size).toBe(frameCadence === "native" ? 31 : frameCadence === "stop_motion_8fps" ? 9 : 13);
  }
  expect(hits).toEqual([false, false, false, true]);
});
