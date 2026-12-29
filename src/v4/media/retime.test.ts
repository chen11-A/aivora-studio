import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTimeline, mapVideoFrame, sourceFrameAtTick, type TimelineDocument } from "../timeline";
import { exportMp4, importMedia, previewFrame, renderPcm, type ImportedMedia, type MediaTools } from "./index";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
let root: string, project: string, original: string;
let source: ImportedMedia, fractional: ImportedMedia, marker: ImportedMedia;
const inventory = new Map<string, ImportedMedia>();
function ffmpeg(args: string[]): Buffer {
  const result = spawnSync(tools.ffmpegPath, ["-hide_banner", "-nostdin", "-v", "error",
    "-threads", "1", "-filter_threads", "1", ...args], { maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
  return result.stdout;
}
function assetPath(id: string): string {
  const entry = inventory.get(id);
  if (!entry) throw new Error("missing effect fixture asset");
  return join(project, entry.relativePath);
}
function luma(path: string): number[] {
  const raw = ffmpeg(["-i", path, "-map", "0:v", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]);
  const size = 32 * 32 * 3 / 2;
  expect(raw.length % size).toBe(0);
  return Array.from({ length: raw.length / size }, (_, i) => raw[i * size]!);
}
function expectFrames(decoded: number[], sourceIds: number[]): void {
  expect(decoded).toHaveLength(sourceIds.length);
  for (const [index, id] of sourceIds.entries()) expect(Math.abs(decoded[index]! - (20 + id * 8))).toBeLessThanOrEqual(2);
}
function pcm(path: string): Buffer {
  return ffmpeg(["-i", path, "-map", "0:a", "-c:a", "pcm_f32le", "-ar", "48000", "-ac", "2", "-f", "f32le", "pipe:1"]);
}
function sample(p: Buffer, at: number, value: number): void {
  expect(p.readFloatLE(at * 8)).toBeCloseTo(value, 5);
  expect(p.readFloatLE(at * 8 + 4)).toBeCloseTo(value, 5);
}
function effects(): TimelineDocument {
  return {
    version: 1, frameRate: { num: 30, den: 1 }, width: 32, height: 32, audioMode: "mixed",
    tracks: [
      { id: "v", kind: "video", clips: [
        { id: "slow", assetId: source.id, sourceInTick: 12500, sourceOutTick: 44500, timelineStartTick: 0,
          retime: { kind: "speed", num: 1, den: 2 }, audio: { participation: "replace" } },
        { id: "fast", assetId: source.id, sourceInTick: 8750, sourceOutTick: 104750, timelineStartTick: 64000,
          retime: { kind: "speed", num: 2, den: 1 }, audio: { participation: "mute" } },
        { id: "hold", assetId: source.id, sourceInTick: 25500, sourceOutTick: 26000, timelineStartTick: 112000,
          retime: { kind: "hold", outputFrames: 5 }, audio: { participation: "mute" } },
      ] },
      { id: "voice", kind: "audio", clips: [{
        id: "independent-marker", assetId: marker.id, sourceInTick: 0, sourceOutTick: 5000,
        timelineStartTick: 63975, audioRole: "dialogue", gain: 1,
      }] },
    ],
  };
}
describe("actual decoded rational speed and hold effects", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-p3-effects-"));
    project = join(root, "project"); await mkdir(project);
    original = join(root, "original24.mov");
    const frac = join(root, "source23.976.mp4"), audio = join(root, "marker.wav");
    // Original frame identity luma markers, independent non-musical rectangular
    // PCM marker and a native constant diagnostic level.
    ffmpeg(["-f", "lavfi", "-i", "nullsrc=s=32x32:r=24:d=1,geq=lum=20+N*8:cb=128:cr=128",
      "-f", "lavfi", "-i", "aevalsrc=0.2|0.2:s=48000:d=1:c=stereo", "-c:v", "libx264",
      "-crf", "0", "-pix_fmt", "yuv420p", "-c:a", "pcm_f32le", original]);
    ffmpeg(["-f", "lavfi", "-i", "nullsrc=s=32x32:r=24000/1001,geq=lum=20+N*8:cb=128:cr=128",
      "-frames:v", "20", "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", frac]);
    ffmpeg(["-f", "lavfi", "-i", "aevalsrc=if(between(n\\,5\\,104)\\,0.4\\,0)|if(between(n\\,5\\,104)\\,0.4\\,0):s=48000:d=1:c=stereo",
      "-c:a", "pcm_f32le", audio]);
    source = await importMedia(original, project, tools); fractional = await importMedia(frac, project, tools);
    marker = await importMedia(audio, project, tools);
    for (const entry of [source, fractional, marker]) inventory.set(entry.id, entry);
  }, 30000);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("renders non-frame-aligned in-points, 0.5×, 2×, and 5-frame freeze; preview shares exact frame identity and independent sample onset", async () => {
    const plan = compileTimeline(effects());
    const expected = [1,1,2,2,2,3,3,4, 0,2,4,5,7,8, 2,2,2,2,2];
    const oracle = Array.from({ length: plan.totalFrames }, (_, frame) =>
      sourceFrameAtTick(mapVideoFrame(plan, frame)!.sourceTick, { num: 24, den: 1 }));
    expect(oracle).toEqual(expected);
    const output = join(root, "effects.mp4");
    const result = await exportMp4(plan, assetPath, output, tools);
    expect(result.probe.video?.frameCount).toBe(19);
    expect(result.probe.durationTick).toBe(152000);
    expectFrames(luma(output), expected);
    for (const frame of [0,2,7,8,9,13,14,18]) {
      const path = join(root, `preview-${frame}.png`);
      await previewFrame(plan, frame, assetPath, path, tools);
      expectFrames(luma(path), [expected[frame]!]);
    }
    const master = join(root, "effect-audio.wav");
    await renderPcm(plan, assetPath, master, tools);
    const actual = pcm(master);
    expect(actual.length).toBe(30400 * 8);
    // Native 0.2 diagnostic source was explicitly replaced/muted, not time-stretched.
    for (const [at, value] of [[0,0],[12799,0],[12800,.4],[12899,.4],[12900,0],[30399,0]] as const) sample(actual, at, value);
    const decodedAac = pcm(output);
    expect(result.probe.audio?.durationTick).toBe(152000);
    expect(decodedAac.length).toBeGreaterThanOrEqual(actual.length);
    expect(decodedAac.length).toBeLessThanOrEqual(actual.length + 8192);
    let peak = 0;
    for (let n = 12700; n < 13000; n++) peak = Math.max(peak, Math.abs(decodedAac.readFloatLE(n * 8)));
    expect(peak).toBeGreaterThan(.1);
    expect(await readFile(assetPath(source.id))).toEqual(await readFile(original));
  }, 30000);

  it("maps fractional source/output rates and 3/2 speed, with explicit zero-gain native silence", async () => {
    const plan = compileTimeline({
      version: 1, frameRate: { num: 30000, den: 1001 }, width: 32, height: 32, audioMode: "mixed",
      tracks: [{ id: "v", kind: "video", clips: [
        { id: "fraction", assetId: fractional.id, sourceInTick: 5003, sourceOutTick: 65063, timelineStartTick: 0,
          retime: { kind: "speed", num: 3, den: 2 }, audio: { participation: "native-mix", gain: 0 } },
        { id: "freeze", assetId: fractional.id, sourceInTick: 31000, sourceOutTick: 32000, timelineStartTick: 40040,
          retime: { kind: "hold", outputFrames: 2 }, audio: { participation: "mute" } },
      ] }],
    });
    const expected = [0,1,2,4,5,3,3];
    const output = join(root, "fractional-effects.mp4");
    const result = await exportMp4(plan, assetPath, output, tools);
    expect(result.probe.video?.frameCount).toBe(expected.length);
    expect(result.probe.durationTick).toBe(56056);
    expectFrames(luma(output), expected);
    for (const frame of [0,3,4,5,6]) {
      const path = join(root, `fraction-${frame}.png`);
      await previewFrame(plan, frame, assetPath, path, tools);
      expectFrames(luma(path), [expected[frame]!]);
    }
    const master = join(root, "fractional-silence.wav");
    await renderPcm(plan, assetPath, master, tools);
    expect(pcm(master).every((byte) => byte === 0)).toBe(true);
  }, 30000);

  it("rejects audible non-1× native ownership at both compiler and renderer, while equal rational speed preserves native audio", async () => {
    const doc = effects();
    const bad: TimelineDocument = { ...doc, tracks: doc.tracks.map((track) => track.kind === "video" ? {
      ...track, clips: track.clips.map((clip) => clip.id === "slow" ? { ...clip, audio: { participation: "native-mix", gain: 1 } } : clip),
    } : track) };
    expect(() => compileTimeline(bad)).toThrow("原声");
    const plan = compileTimeline(doc);
    const forged = { ...plan, videoSpans: plan.videoSpans.map((span) => span.clipId === "slow" ? {
      ...span, nativeAudio: { participation: "native-mix" as const, gain: 1 },
    } : span) };
    const output = join(root, "forged.mp4");
    await expect(exportMp4(forged, assetPath, output, tools)).rejects.toThrow("原声");
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    const normal = compileTimeline({
      version: 1, frameRate: { num: 30, den: 1 }, width: 32, height: 32, audioMode: "native",
      tracks: [{ id: "v", kind: "video", clips: [{ id: "unit", assetId: source.id, sourceInTick: 0, sourceOutTick: 24000,
        timelineStartTick: 0, retime: { kind: "speed", num: 2, den: 2 } }] }],
    });
    const master = join(root, "1x-native.wav");
    await renderPcm(normal, assetPath, master, tools);
    const data = pcm(master);
    expect(data.length).toBe(4800 * 8);
    sample(data, 0, .2); sample(data, 4799, .2);
  }, 30000);
});
