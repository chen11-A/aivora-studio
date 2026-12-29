import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { probeMedia, type MediaTools } from "../media";
import { inspectVfrSource, mapVfrFrames, normalizeVfr, sourceDuration } from "./index";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
let root: string, source: string, leadingAudio: string;
function ffmpeg(args: string[]): Buffer {
  const result = spawnSync(tools.ffmpegPath, ["-hide_banner", "-nostdin", "-v", "error",
    "-threads", "1", "-filter_threads", "1", ...args], { maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
  return result.stdout;
}
function fixture(file: string, leading = false): void {
  // 8 original 10fps-coded luma IDs; actual PTS 0,.1,.2,.5,.6,.7,.8,.9.
  // Audio is an original non-musical rectangular marker with known positive .2s origin
  // (or negative relative audio origin for the unsupported negative control).
  ffmpeg([...(leading ? ["-itsoffset", "0.2"] : []),
    "-f", "lavfi", "-i", "nullsrc=s=32x32:r=10:d=0.8",
    ...(!leading ? ["-itsoffset", "0.2"] : []), "-f", "lavfi", "-i", "aevalsrc=if(between(n\\,4800\\,4847)\\,0.5\\,0):s=48000:d=0.6",
    "-vf", "geq=lum=30+N*20:cb=128:cr=128,setpts=PTS+if(gte(N\\,3)\\,2\\,0)",
    "-fps_mode", "vfr", "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p",
    "-c:a", "pcm_f32le", "-f", "matroska", file]);
}
function luma(path: string): number[] {
  const raw = ffmpeg(["-i", path, "-map", "0:v", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]);
  const frameBytes = 32 * 32 * 3 / 2;
  expect(raw.length % frameBytes).toBe(0);
  return Array.from({ length: raw.length / frameBytes }, (_, i) => raw[i * frameBytes]!);
}
function samples(path: string): Buffer {
  return ffmpeg(["-i", path, "-map", "0:a", "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"]);
}
const options = { frameRate: { num: 20, den: 1 }, maxGapTick: 240000 / 2, maxOutputFrames: 100 };
describe("explicit real VFR working copy", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-vfr-"));
    source = join(root, "variable 原始.mkv");
    leadingAudio = join(root, "audio before video.mkv");
    fixture(source);
    fixture(leadingAudio, true);
  });
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("proves original PTS and actual 20fps decode identities, preserving original and audio samples/offset", async () => {
    const originalBytes = await readFile(source);
    await expect(probeMedia(source, tools)).rejects.toThrow("VFR");
    const plan = await inspectVfrSource(source, tools);
    expect(plan.video.variable).toBe(true);
    expect(plan.video.frames).toEqual(["0","100","200","500","600","700","800","900"]);
    expect(sourceDuration(plan.video)).toEqual({ num: "1000", den: "1000" });
    expect(plan.video.maxGapTick).toBe(72000);
    expect(plan.audio?.firstPts).toBe("200");
    expect(plan.audio?.sampleCount).toBe(28800);
    const target = join(root, "working copy");
    const result = await normalizeVfr(source, target, options, tools);
    const manifest = JSON.parse(await readFile(result.manifestPath, "utf8")) as typeof result.manifest;
    expect(manifest).toEqual(result.manifest);
    expect(manifest.original.sha256).toBe(plan.sha256);
    expect(await readFile(result.originalPath)).toEqual(originalBytes);
    expect(await readFile(source)).toEqual(originalBytes);
    const mapped = [0,0,1,1,2,2,2,2,2,2,3,3,4,4,5,5,6,6,7,7];
    expect(manifest.mapping.map((item) => item.sourceFrame)).toEqual(mapped);
    expect(manifest.mapping[10]).toEqual({ outputFrame: 10, outputTick: 120000, sourceFrame: 3, sourcePts: "500" });
    expect(luma(result.derivativePath)).toEqual(mapped.map((i) => 30 + i * 20));
    expect((await probeMedia(result.derivativePath, tools)).video?.frameCount).toBe(20);
    expect(manifest.derivative.probe.durationTick).toBe(240000);
    expect(manifest.audio).toMatchObject({ sampleRate: 48000, channels: 1, decodedSamples: 28800, outputOffsetSamples: 9600 });
    expect(manifest.audio?.offsetQuantizationSeconds.num).toBe("0");
    expect(manifest.derivative.probe.audio?.startTick).toBe(48000);
    const pcm = samples(result.derivativePath);
    expect(pcm).toEqual(samples(source));
    expect(pcm.length).toBe(28800 * 4);
    expect(pcm.readFloatLE(4799 * 4)).toBe(0);
    expect(pcm.readFloatLE(4800 * 4)).toBe(.5);
    expect(pcm.readFloatLE(4848 * 4)).toBe(0);
    const old = await readFile(result.derivativePath);
    await expect(normalizeVfr(source, target, options, tools)).rejects.toThrow("已存在");
    expect(await readFile(result.derivativePath)).toEqual(old);
  }, 30000);

  it("uses a separately confirmed fractional target rate and reports the exclusive duration rounding", async () => {
    const rate = { num: 30000, den: 1001 };
    const result = await normalizeVfr(source, join(root, "fractional"), { ...options, frameRate: rate }, tools);
    expect(result.manifest.targetRate).toEqual(rate);
    expect(result.manifest.mapping).toHaveLength(30);
    expect(result.manifest.outputVideoDurationTick).toBe(240240);
    const extra = result.manifest.durationRoundingSeconds;
    expect(Number(extra.num) / Number(extra.den)).toBeCloseTo(.001, 9);
    expect(luma(result.derivativePath)).toEqual(result.manifest.mapping.map((item) => 30 + item.sourceFrame * 20));
    expect(result.manifest.audio?.decodedSamples).toBe(28800);
    expect(result.manifest.audio?.outputOffsetSamples).toBe(9600);
  }, 30000);

  it("rejects unconfirmed long hold, frame budget, leading audio and abort without publishing a package", async () => {
    const inspection = await inspectVfrSource(source, tools);
    expect(() => mapVfrFrames(inspection.video, { ...options, maxOutputFrames: 19 })).toThrow("帧数范围");
    const tooLong = join(root, "unconfirmed hold");
    await expect(normalizeVfr(source, tooLong, { ...options, maxGapTick: 24000 }, tools)).rejects.toThrow("时间戳间隔");
    await expect(stat(tooLong)).rejects.toMatchObject({ code: "ENOENT" });
    const negative = join(root, "leading rejected");
    await expect(normalizeVfr(leadingAudio, negative, options, tools)).rejects.toThrow("先于第一画面");
    await expect(stat(negative)).rejects.toMatchObject({ code: "ENOENT" });
    const cancelled = join(root, "cancelled");
    const abort = new AbortController(); abort.abort();
    await expect(normalizeVfr(source, cancelled, options, tools, abort.signal)).rejects.toThrow("取消");
    await expect(stat(cancelled)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30000);
});
