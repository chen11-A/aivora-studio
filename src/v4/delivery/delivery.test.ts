import { spawnSync } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTimeline, type RenderPlan } from "../timeline";
import { exportOtioPackage, verifyOtioPackage } from "./index";
import type { MediaTools } from "../media";

const tools: MediaTools = { ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe" };
const t = 240_000;
const options = { name: "测试故事", revision: 17, purpose: "production" as const };
let root: string;
let actual: Map<string, string>;
function generate(args: string[]) {
  const p = spawnSync(tools.ffmpegPath, ["-hide_banner", "-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1", ...args], { windowsHide: true });
  if (p.status !== 0) throw p.error ?? new Error(p.stderr.toString());
}
function resolver(id: string) { const path = actual.get(id); if (!path) throw new Error("missing fixture"); return path; }
function plan(native = false, dissolve = false): RenderPlan {
  const videoClips = [
    { id: "shot1", assetId: "v1", sourceInTick: t/2, sourceOutTick: 3*t/2, timelineStartTick: 0 },
    { id: "shot2", assetId: "v2", sourceInTick: t/2, sourceOutTick: 3*t/2, timelineStartTick: t, ...(dissolve ? {transitionIn:{kind:"dissolve" as const,frames:5,leftClipId:"shot1"}} : {}) },
    { id: "repeat", assetId: "v1", sourceInTick: t, sourceOutTick: 2*t, timelineStartTick: 2*t },
  ];
  return compileTimeline({ version: 1, frameRate: { num: 30, den: 1 }, width: 64, height: 36, audioMode: native ? "native" : "tracks",
    tracks: [{ id: "V1", kind: "video", clips: videoClips }, ...(native ? [] : [{ id: "Dialogue", kind: "audio" as const,
      clips: [{ id: "marker", assetId: "a1", sourceInTick: t/4, sourceOutTick: t, timelineStartTick: t/2 }] }])] });
}
describe("portable OTIO hard-cut package", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-otio-"));
    const a = join(root, "素材 A #.mp4"), b = join(root, "素材 B #.mp4"), audio = join(root, "声轨.wav");
    generate(["-f", "lavfi", "-i", "testsrc2=s=64x36:r=24:d=2.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", a]);
    generate(["-f", "lavfi", "-i", "testsrc2=s=64x36:r=30:d=2.5", "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000:duration=2.5",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", b]);
    generate(["-f", "lavfi", "-i", "sine=frequency=800:sample_rate=48000:duration=2", "-c:a", "pcm_s16le", audio]);
    actual = new Map([["v1", a], ["v2", b], ["a1", audio]]);
  }, 20_000);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("exports actual mixed-source-rate cut ranges, audio gaps, repeated assets; relocation survives loss of original media paths", async () => {
    const output = join(root, "打包 #1");
    const result = await exportOtioPackage(plan(), resolver, output, tools, options);
    expect(result).toMatchObject({ mediaCount: 3, revision: 17, receivingClient: "not-tested" });
    const timeline = JSON.parse(await readFile(result.timelinePath, "utf8"));
    expect(timeline.tracks.children.map((track: { kind: string }) => track.kind)).toEqual(["Video", "Audio"]);
    const video = timeline.tracks.children[0].children;
    expect(video[0].source_range.start_time).toMatchObject({ value: 12, rate: 24 });
    expect(video[1].source_range.start_time).toMatchObject({ value: 15, rate: 30 });
    expect(video[2].media_references.DEFAULT_MEDIA.target_url).toBe(video[0].media_references.DEFAULT_MEDIA.target_url);
    const sound = timeline.tracks.children[1].children;
    expect(sound[0].OTIO_SCHEMA).toBe("Gap.1");
    expect(sound[0].source_range.duration.value).toBe(t/2);
    expect(sound[1].source_range.start_time.value).toBe(t/4);
    expect(sound[2].source_range.duration.value).toBe(7*t/4);
    expect(JSON.stringify(timeline)).not.toContain(root);
    const relocated = join(root, "new folder # 中文");
    await rename(output, relocated);
    for (const p of actual.values()) await rename(p, p + ".offline");
    try {
      expect(await verifyOtioPackage(relocated)).toMatchObject({ directory: await realpath(relocated), mediaCount: 3, revision: 17 });
      for (const source of [video[0], video[1], sound[1]]) {
        expect((await stat(join(relocated, source.media_references.DEFAULT_MEDIA.target_url))).isFile()).toBe(true);
      }
    } finally {
      for (const p of actual.values()) await rename(p + ".offline", p);
    }
    // Test fixtures are removed at normal teardown. Optional developer-only path
    // to emit an actual package for independent official OTIO parser validation.
    const validatePath = process.env.AIVORA_TEST_OTIO_COPY;
    if (validatePath) await cp(relocated, validatePath, { recursive: true, force: false, errorOnExist: true });
  }, 30_000);

  it("models native audio on audio track with exact gaps, never invents a clean dialogue stem", async () => {
    const result = await exportOtioPackage(plan(true), resolver, join(root, "native"), tools, options);
    const json = JSON.parse(await readFile(result.timelinePath, "utf8"));
    const a = json.tracks.children[1];
    expect(a.kind).toBe("Audio"); expect(a.name).toBe("Native source audio");
    expect(a.children.map((c: { OTIO_SCHEMA: string }) => c.OTIO_SCHEMA)).toEqual(["Gap.1", "Clip.2", "Gap.1"]);
    expect(a.children[1].media_references.DEFAULT_MEDIA.target_url).toBe(json.tracks.children[0].children[1].media_references.DEFAULT_MEDIA.target_url);
  }, 20_000);

  it("rejects missing/corrupt media and altered timeline references on reopen", async () => {
    const result = await exportOtioPackage(plan(), resolver, join(root, "corruption"), tools, options);
    const json = JSON.parse(await readFile(result.timelinePath, "utf8"));
    const media = join(result.directory, json.tracks.children[0].children[0].media_references.DEFAULT_MEDIA.target_url);
    await rename(media, media + ".old");
    await expect(verifyOtioPackage(result.directory)).rejects.toThrow();
    await writeFile(media, "corrupted");
    await expect(verifyOtioPackage(result.directory)).rejects.toThrow("摘要");
    await rm(media); await rename(media + ".old", media);
    await writeFile(result.timelinePath, JSON.stringify({ ...json, name: "changed" }));
    await expect(verifyOtioPackage(result.directory)).rejects.toThrow("不一致");
  }, 20_000);

  it("does not overwrite existing directory or silently lose unsupported edit features", async () => {
    const output = join(root, "already"); await mkdir(output);
    await writeFile(join(output, "user.txt"), "preserve");
    await expect(exportOtioPackage(plan(), resolver, output, tools, options)).rejects.toThrow();
    expect(await readFile(join(output, "user.txt"), "utf8")).toBe("preserve");
    const rejected = join(root, "unsupported");
    await expect(exportOtioPackage(plan(), resolver, rejected, tools, { ...options, unsupportedFeatures: ["烧录字幕"] })).rejects.toThrow("烧录字幕");
    await expect(stat(rejected)).rejects.toMatchObject({ code: "ENOENT" });
    const independentMixed: RenderPlan = { ...plan(), audioMode: "mixed", audioSpans: plan().audioSpans.map(span=>({...span,role:"dialogue"})) };
    // The actual second video has AAC, even with no participating native span.
    await expect(exportOtioPackage(independentMixed,resolver,rejected,tools,options)).rejects.toThrow("画面素材实际无音轨");
    await expect(stat(rejected)).rejects.toMatchObject({ code: "ENOENT" });
    const nativeMixed:RenderPlan={...independentMixed,videoSpans:independentMixed.videoSpans.map((span,i)=>i===1?{...span,nativeAudio:{participation:"native-mix",gain:1}}:span)};
    await expect(exportOtioPackage(nativeMixed,resolver,rejected,tools,options)).rejects.toThrow("参与原声");
    await expect(stat(rejected)).rejects.toMatchObject({code:"ENOENT"});
    const p = plan();
    const equalDurationHold = { ...p, videoSpans: [{ ...p.videoSpans[0]!, retime:{kind:"hold" as const,outputFrames:p.videoSpans[0]!.outputFrames} }, ...p.videoSpans.slice(1)] };
    await expect(exportOtioPackage(equalDurationHold,resolver,rejected,tools,options)).rejects.toThrow("变速或定格");
    await expect(stat(rejected)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(exportOtioPackage(plan(false,true),resolver,rejected,tools,options)).rejects.toThrow("叠化");
    await expect(stat(rejected)).rejects.toMatchObject({ code: "ENOENT" });
    const changedGain = { ...p, audioSpans: [{ ...p.audioSpans[0]!, gain: 0.5 }] };
    await expect(exportOtioPackage(changedGain, resolver, rejected, tools, options)).rejects.toThrow("增益");
    await expect(stat(rejected)).rejects.toMatchObject({ code: "ENOENT" });
    const misaligned = { ...p, videoSpans: [{ ...p.videoSpans[0]!, sourceInTick: t/2 + 5, sourceOutTick: 3*t/2 + 5 }, ...p.videoSpans.slice(1)] };
    await expect(exportOtioPackage(misaligned, resolver, rejected, tools, options)).rejects.toThrow("非帧对齐");
    await expect(stat(rejected)).rejects.toMatchObject({ code: "ENOENT" });
  }, 20_000);
});
