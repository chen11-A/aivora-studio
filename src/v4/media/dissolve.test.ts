import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTimeline, mapVideoFrame, type TimelineDocument } from "../timeline";
import { exportMp4, importMedia, previewFrame, renderPcm, type ImportedMedia, type MediaTools } from "./index";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
let root: string, project: string, originalA: string, originalB: string;
let a: ImportedMedia, b: ImportedMedia, marker: ImportedMedia;
const inventory = new Map<string, ImportedMedia>();
function ffmpeg(args: string[]): Buffer {
  const result = spawnSync(tools.ffmpegPath, ["-hide_banner", "-nostdin", "-v", "error",
    "-threads", "1", "-filter_threads", "1", ...args], { maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
  return result.stdout;
}
function assetPath(id: string): string {
  const entry = inventory.get(id);
  if (!entry) throw new Error("missing dissolve fixture");
  return join(project, entry.relativePath);
}
function luma(path: string): number[] {
  const raw = ffmpeg(["-i", path, "-map", "0:v", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]);
  const size = 32 * 32 * 3 / 2;
  expect(raw.length % size).toBe(0);
  return Array.from({ length: raw.length / size }, (_, i) => raw[i * size]!);
}
function expectLuma(actual: number[], expected: number[]): void {
  expect(actual).toHaveLength(expected.length);
  for (const [i, value] of expected.entries()) expect(Math.abs(actual[i]! - value)).toBeLessThanOrEqual(2);
}
function pcm(path: string): Buffer {
  return ffmpeg(["-i", path, "-map", "0:a", "-c:a", "pcm_f32le", "-ar", "48000", "-ac", "2", "-f", "f32le", "pipe:1"]);
}
function sample(p: Buffer, at: number, value: number): void {
  expect(p.readFloatLE(at * 8)).toBeCloseTo(value, 5);
  expect(p.readFloatLE(at * 8 + 4)).toBeCloseTo(value, 5);
}
function document(): TimelineDocument {
  return {
    version: 1, frameRate: { num: 30, den: 1 }, width: 32, height: 32, audioMode: "mixed",
    tracks: [
      { id: "v", kind: "video", clips: [
        { id: "a", assetId: a.id, sourceInTick: 10250, sourceOutTick: 74250, timelineStartTick: 0,
          audio: { participation: "clean-ambient", gain: 1 } },
        { id: "b", assetId: b.id, sourceInTick: 40250, sourceOutTick: 88250, timelineStartTick: 64000,
          audio: { participation: "clean-ambient", gain: 1 }, transitionIn: { kind: "dissolve", leftClipId: "a", frames: 4 } },
      ] },
      { id: "dialogue", kind: "audio", clips: [{ id: "marker", assetId: marker.id, sourceInTick: 0,
        sourceOutTick: 5000, timelineStartTick: 63975, audioRole: "dialogue", gain: 1 }] },
    ],
  };
}
describe("actual dissolve samples and hard-cut audio contract", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-p3-dissolve-")); project = join(root, "project"); await mkdir(project);
    originalA = join(root, "A 24.mov"); originalB = join(root, "B 30.mov");
    const sound = join(root, "independent marker.wav");
    // Distinct per-frame original luma identities and constant diagnostic base
    // audio, plus an independent non-musical rectangular marker.
    for (const [path,fps,lumaExpr,level] of [[originalA,24,"20+N*4",.1],[originalB,30,"120+N*3",.2]] as const) {
      ffmpeg(["-f", "lavfi", "-i", `nullsrc=s=32x32:r=${fps}:d=1,geq=lum=${lumaExpr}:cb=128:cr=128`,
        "-f", "lavfi", "-i", `aevalsrc=${level}|${level}:s=48000:d=1:c=stereo`,
        "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", "-c:a", "pcm_f32le", path]);
    }
    ffmpeg(["-f", "lavfi", "-i", "aevalsrc=if(between(n\\,5\\,104)\\,0.3\\,0)|if(between(n\\,5\\,104)\\,0.3\\,0):s=48000:d=1:c=stereo",
      "-c:a", "pcm_f32le", sound]);
    a = await importMedia(originalA, project, tools); b = await importMedia(originalB, project, tools);
    marker = await importMedia(sound, project, tools);
    for (const entry of [a,b,marker]) inventory.set(entry.id, entry);
  }, 30000);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("decodes true B pre-in frames with exact blend endpoints/interior and no change to cut position or native/independent audio", async () => {
    const plan = compileTimeline(document());
    expect(plan.totalFrames).toBe(14);
    expect(plan.transitions).toEqual([{ kind: "dissolve", frames: 4, leftClipId: "a", rightClipId: "b",
      startFrame: 4, endFrame: 8, sourceInTick: 8250 }]);
    expect([4,5,6,7].map((n) => mapVideoFrame(plan,n)!.contributors.map((c) => [c.span.clipId,c.sourceTick,c.weightNumerator,c.weightDenominator,c.handle]))).toEqual([
      [["a",42250,3,3,false],["b",8250,0,3,true]],
      [["a",50250,2,3,false],["b",16250,1,3,true]],
      [["a",58250,1,3,false],["b",24250,2,3,true]],
      [["a",66250,0,3,false],["b",32250,3,3,true]],
    ]);
    // A IDs [1,1,2,3,4,5,5,6]; B handle IDs [1,2,3,4], then B starts at ID5.
    // Window blends normalized 8-bit YUV exactly with rational weights.
    const expected = [24,24,28,32,36,68,99,132,135,138,141,144,147,150];
    const output = join(root, "dissolve.mp4");
    const result = await exportMp4(plan, assetPath, output, tools);
    expect(result.probe.video?.frameCount).toBe(14);
    expect(result.probe.durationTick).toBe(112000);
    expectLuma(luma(output), expected);
    for (const frame of [0,3,4,5,6,7,8,13]) {
      const preview = join(root, `preview-${frame}.png`);
      await previewFrame(plan, frame, assetPath, preview, tools);
      expectLuma(luma(preview), [expected[frame]!]);
    }
    const master = join(root, "hard cut audio.wav");
    await renderPcm(plan, assetPath, master, tools);
    const actual = pcm(master);
    expect(actual.length).toBe(22400 * 8);
    // The entire pre-cut visual blend still has only A's .1 native audio.
    // At the original cut, B .2 plus independent .3 begins; it is not double-mixed.
    for (const [at, val] of [[0,.1],[6400,.1],[11200,.1],[12799,.1],[12800,.5],[12899,.5],[12900,.2],[22399,.2]] as const) sample(actual, at, val);
    expect(result.probe.audio?.durationTick).toBe(112000);
    const delivered = pcm(output);
    expect(delivered.length).toBeGreaterThanOrEqual(actual.length);
    expect(delivered.length).toBeLessThanOrEqual(actual.length + 8192);
    expect(await readFile(assetPath(a.id))).toEqual(await readFile(originalA));
    expect(await readFile(assetPath(b.id))).toEqual(await readFile(originalB));
  }, 30000);

  it("handles a two-frame full-left transition at fractional output rate with no prefix", async () => {
    const plan = compileTimeline({
      version: 1, frameRate: { num: 30000, den: 1001 }, width: 32, height: 32, audioMode: "tracks",
      tracks: [{ id: "v", kind: "video", clips: [
        { id: "a2", assetId: a.id, sourceInTick: 10250, sourceOutTick: 26266, timelineStartTick: 0 },
        { id: "b2", assetId: b.id, sourceInTick: 40250, sourceOutTick: 56266, timelineStartTick: 16016,
          transitionIn: { kind: "dissolve", leftClipId: "a2", frames: 2 } },
      ] }],
    });
    // First outgoing A source frame 1, next B pre-in 32242 -> B frame4,
    // actual cut B source 40250->5 and 48258->6.
    const expected = [24,132,135,138];
    const out = join(root, "full-left.mp4");
    const result = await exportMp4(plan, assetPath, out, tools);
    expect(result.probe.video?.frameCount).toBe(4);
    expect(result.probe.durationTick).toBe(32032);
    expectLuma(luma(out), expected);
    for (const frame of [0,1,2]) {
      const path = join(root, `full-${frame}.png`);
      await previewFrame(plan, frame, assetPath, path, tools);
      expectLuma(luma(path), [expected[frame]!]);
    }
  }, 30000);

  it("rejects insufficient real handle and forged plan, without publishing; mixed voice protection stays active", async () => {
    const doc = document();
    const missing: TimelineDocument = { ...doc, tracks: doc.tracks.map((track) => track.kind === "video" ? {
      ...track, clips: track.clips.map((clip) => clip.id === "b" ? { ...clip, sourceInTick: 10000, sourceOutTick: 58000 } : clip),
    } : track) };
    expect(() => compileTimeline(missing)).toThrow("入点");
    const mixed: TimelineDocument = { ...doc, tracks: doc.tracks.map((track) => track.kind === "video" ? {
      ...track, clips: track.clips.map((clip) => clip.id === "b" ? { ...clip, audio: { participation: "native-mix", gain: 1 } } : clip),
    } : track) };
    expect(() => compileTimeline(mixed)).toThrow("对白");
    const plan = compileTimeline(doc);
    const forged = { ...plan, transitions: plan.transitions.map((transition) => ({ ...transition, sourceInTick: 0 })) };
    const path = join(root, "forged.mp4");
    await expect(exportMp4(forged, assetPath, path, tools)).rejects.toThrow("叠化");
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
