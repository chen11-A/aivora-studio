import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTimeline, frameToTick, sourceFrameAtTick } from "../timeline";
import { exportMp4, importMedia, previewFrame, probeMedia } from "./index";
import type { ImportedMedia, MediaTools } from "./types";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
const outputRate = { num: 30000, den: 1001 };
const sourceA = { num: 24000, den: 1001 };
const width = 32, height = 32;
let root: string;
let project: string;
let a: ImportedMedia, b: ImportedMedia, audio: ImportedMedia;
let aPath: string, bPath: string, audioPath: string;
const inventory = new Map<string, ImportedMedia>();
function ffmpeg(args: string[]): Buffer {
  const result = spawnSync(tools.ffmpegPath, [
    "-hide_banner", "-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1", ...args,
  ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
  return result.stdout;
}
function makeVideo(path: string, fps: string, value: number, frames: number): void {
  ffmpeg([
    "-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=${fps},geq=lum=${value}+N:cb=128:cr=128`,
    "-frames:v", String(frames), "-c:v", "libx264", "-crf", "0", "-g", "90", "-pix_fmt", "yuv420p", path,
  ]);
}
function assetPath(assetId: string): string {
  const media = inventory.get(assetId);
  if (!media) throw new Error("fixture asset not found");
  return join(project, media.relativePath);
}
function mediaPlan(native = false) {
  const startA = frameToTick(24, sourceA);
  const startB = frameToTick(8, outputRate);
  const second = frameToTick(150, outputRate);
  const third = frameToTick(154, outputRate);
  const fourth = frameToTick(162, outputRate);
  const total = frameToTick(166, outputRate);
  const clip = (id: string, assetId: string, from: number, start: number, end: number) => ({
    id, assetId, sourceInTick: from, sourceOutTick: from + end - start, timelineStartTick: start,
  });
  return compileTimeline({
    version: 1, frameRate: outputRate, width, height, audioMode: native ? "native" : "tracks",
    tracks: [
      { id: "v1", kind: "video", clips: [
        clip("scene1-shot1", a.id, startA, 0, second),
        clip("scene1-shot2", b.id, startB, second, third),
        clip("scene2-shot3", a.id, 16016, third, fourth),
        clip("scene2-shot4", b.id, startB, fourth, total),
      ] },
      ...native ? [] : [{ id: "dialogue", kind: "audio" as const, clips: [
        // Complete sample grid ends 3 ticks before video ends; last sample is silence.
        { id: "marker", assetId: audio.id, sourceInTick: 0,
          sourceOutTick: Math.floor(total / 5) * 5, timelineStartTick: 0 },
      ] }],
    ],
  });
}
function pixelLuma(path: string): number[] {
  const raw = ffmpeg([
    "-i", path, "-map", "0:v", "-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "yuv420p", "pipe:1",
  ]);
  const pitch = width * height * 3 / 2;
  expect(raw.length % pitch).toBe(0);
  return Array.from({ length: raw.length / pitch }, (_, i) => raw[i * pitch]!);
}

describe("Phase 0 local media worker (actual FFmpeg/FFprobe)", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-v4-media-"));
    project = join(root, "测试 project");
    await mkdir(project);
    aPath = join(root, "source A.mp4");
    bPath = join(root, "source B.mp4");
    audioPath = join(root, "marker.wav");
    makeVideo(aPath, "24000/1001", 16, 160);
    makeVideo(bPath, "30000/1001", 180, 20);
    // Original non-musical 10 ms threshold event, 5 frames before frame 150.
    ffmpeg(["-f", "lavfi", "-i", "aevalsrc=if(between(n\\,232232\\,232711)\\,0.8\\,0):s=48000:d=6",
      "-c:a", "pcm_s16le", audioPath]);
    a = await importMedia(aPath, project, tools);
    b = await importMedia(bPath, project, tools);
    audio = await importMedia(audioPath, project, tools);
    for (const m of [a, b, audio]) inventory.set(m.id, m);
  }, 30_000);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("copies immutable original bytes and deduplicates verified content", async () => {
    expect(await readFile(assetPath(a.id))).toEqual(await readFile(aPath));
    const again = await importMedia(aPath, project, tools);
    expect(again.id).toBe(a.id);
    expect(again.relativePath).toBe(a.relativePath);
    expect(a.probe.video?.frameCount).toBe(160);
    expect(a.probe.video?.frameRate).toEqual(sourceA);
    expect(a.probe.durationTick).toBe(frameToTick(160, sourceA));
    expect(a.byteLength).toBe((await stat(aPath)).size);
  });

  it("renders four edited hard cuts and matches mixed-rate preview frame IDs", async () => {
    const plan = mediaPlan();
    const out = join(root, "result.mp4");
    const result = await exportMp4(plan, assetPath, out, tools);
    expect(result.probe.video?.frameCount).toBe(166);
    expect(result.probe.durationTick).toBe(plan.totalTicks);
    expect(result.probe.audio?.durationTick).toBe(plan.totalAudioSamples48k * 5);
    const vals = pixelLuma(out);
    expect(vals).toHaveLength(166);
    const expected = [
      16 + sourceFrameAtTick(frameToTick(24, sourceA) + frameToTick(149, outputRate), sourceA),
      180 + 8,
      180 + 9,
    ];
    for (const [offset, sourceValue] of expected.entries()) {
      const frame = 149 + offset;
      expect(Math.abs(vals[frame]! - sourceValue)).toBeLessThanOrEqual(2);
      const image = join(root, `frame-${frame}.png`);
      await previewFrame(plan, frame, assetPath, image, tools);
      const pngLuma = pixelLuma(image)[0]!;
      expect(Math.abs(pngLuma - sourceValue)).toBeLessThanOrEqual(2);
    }
    // The later reuse of A still starts at its own source in-point.
    expect(Math.abs(vals[154]! - (16 + sourceFrameAtTick(16016, sourceA)))).toBeLessThanOrEqual(2);
    const pcm = ffmpeg(["-i", out, "-map", "0:a", "-ac", "1", "-ar", "48000",
      "-f", "s16le", "pipe:1"]);
    let peak = 0, index = 0;
    for (let sample = 0; sample < pcm.length / 2; sample++) {
      const amplitude = Math.abs(pcm.readInt16LE(sample * 2));
      if (amplitude > peak) { peak = amplitude; index = sample; }
    }
    expect(peak).toBeGreaterThan(3000);
    expect(index).toBeGreaterThanOrEqual(232232 - 64);
    expect(index).toBeLessThanOrEqual(232711 + 64);
    await expect(exportMp4(plan, assetPath, out, tools)).rejects.toThrow("已存在");
    expect((await probeMedia(out, tools)).video?.frameCount).toBe(166);
    await expect(previewFrame(plan, 166, assetPath, join(root, "invalid.png"), tools)).rejects.toThrow();
    expect(await readFile(assetPath(a.id))).toEqual(await readFile(aPath));
  }, 30_000);

  it("publishes no file for an aborted job and supplies silent native track for silent clips", async () => {
    const aborted = join(root, "aborted.mp4");
    const controller = new AbortController();
    controller.abort();
    await expect(exportMp4(mediaPlan(), assetPath, aborted, tools, controller.signal)).rejects.toThrow("取消");
    await expect(stat(aborted)).rejects.toMatchObject({ code: "ENOENT" });
    const out = join(root, "silent.mp4");
    const result = await exportMp4(mediaPlan(true), assetPath, out, tools);
    expect(result.probe.audio?.sampleRate).toBe(48000);
    const pcm = ffmpeg(["-i", out, "-map", "0:a", "-ac", "1", "-f", "s16le", "pipe:1"]);
    expect(pcm.every((byte) => byte === 0)).toBe(true);
  }, 30_000);

  it("preserves native source audio with a real positive AV stream offset", async () => {
    const source = join(root, "native-offset.mov");
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=32x32:r=30:d=2",
      "-itsoffset", "0.2", "-f", "lavfi", "-i",
      "aevalsrc=if(between(n\\,24000\\,24479)\\,0.8\\,0):s=48000:d=1.8",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", source,
    ]);
    const imported = await importMedia(source, project, tools);
    inventory.set(imported.id, imported);
    expect(imported.probe.audio?.startTick).toBe(48000);
    const plan = compileTimeline({
      version: 1, frameRate: { num: 30, den: 1 }, width, height,
      tracks: [{ id: "v", kind: "video", clips: [{
        id: "native-start-trim", assetId: imported.id, sourceInTick: 48000,
        sourceOutTick: 288000, timelineStartTick: 0,
      }] }],
    });
    const out = join(root, "native-offset-render.mp4");
    const result = await exportMp4(plan, assetPath, out, tools);
    expect(result.probe.video?.frameCount).toBe(30);
    expect(result.probe.audio?.durationTick).toBe(240000);
    const pcm = ffmpeg(["-i", out, "-map", "0:a", "-ac", "1", "-ar", "48000",
      "-f", "s16le", "pipe:1"]);
    let peak = 0, index = 0;
    for (let sample = 0; sample < pcm.length / 2; sample++) {
      const amplitude = Math.abs(pcm.readInt16LE(sample * 2));
      if (amplitude > peak) { peak = amplitude; index = sample; }
    }
    expect(peak).toBeGreaterThan(3000);
    expect(index).toBeGreaterThanOrEqual(24000 - 64);
    expect(index).toBeLessThanOrEqual(24479 + 64);
  }, 30_000);

  it("does not accept nominal FPS when actual source frame timestamps vary", async () => {
    const source = join(root, "vfr.mp4");
    ffmpeg([
      "-f", "lavfi", "-i", "testsrc2=s=32x32:r=30:d=1",
      "-vf", "setpts=PTS+if(gte(N\\,5)\\,2\\,0)",
      "-fps_mode", "vfr", "-c:v", "libx264", "-pix_fmt", "yuv420p", source,
    ]);
    await expect(probeMedia(source, tools)).rejects.toThrow("VFR");
    await expect(importMedia(source, project, tools)).rejects.toThrow("VFR");
  });

  it("rejects out of range source even if timeline is valid without inventory", async () => {
    const doc = compileTimeline({
      version: 1, frameRate: outputRate, width, height, tracks: [{ id: "v", kind: "video", clips: [{
        id: "too-long", assetId: b.id, sourceInTick: 0, sourceOutTick: frameToTick(21, outputRate), timelineStartTick: 0,
      }] }],
    });
    const out = join(root, "overrun.mp4");
    await expect(exportMp4(doc, assetPath, out, tools)).rejects.toThrow("越界");
    await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
