import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTimeline, type TimelineDocument } from "../timeline";
import { compileSubtitles, exportSrt, parseSrt, type SubtitleDocument } from "../subtitles";
import { exportMp4, importMedia, previewFrame, type ImportedMedia, type MediaTools } from "./index";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
const fontPath = resolve("resources/fonts/NotoSansCJK-Regular.ttc");
const fontName = "Noto Sans CJK SC";
const width = 640, height = 360;
const target = { targetLufs: -16, truePeakDb: -1.5, lra: 7 };
let root: string, project: string, original: string;
let source: ImportedMedia, quiet: ImportedMedia, crest: ImportedMedia;
const inventory = new Map<string, ImportedMedia>();
function ffmpeg(args: string[]): Buffer {
  const result = spawnSync(tools.ffmpegPath, ["-hide_banner", "-nostdin", "-v", "error",
    "-threads", "1", "-filter_threads", "1", ...args], { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
  return result.stdout;
}
function asset(id: string): string {
  const entry = inventory.get(id);
  if (!entry) throw new Error("missing fixture asset");
  return join(project, entry.relativePath);
}
const tick = (seconds: number) => Math.round(240000 * seconds);
function doc(media = source, start = 0, mute = false): TimelineDocument {
  return {
    version: 1, frameRate: { num: 24, den: 1 }, width, height, audioMode: mute ? "tracks" : "native",
    tracks: [{ id: "v", kind: "video", clips: [{ id: "clip", assetId: media.id, sourceInTick: tick(start),
      sourceOutTick: tick(start + 4), timelineStartTick: 0 }] }],
  };
}
function subtitles(): SubtitleDocument {
  const line = (id: string, text: string, start: number, end: number) => ({
    id, beatId: id, shotId: "clip", originClipId: "clip", videoAssetId: source.id,
    sourceInTick: tick(start), sourceOutTick: tick(end), sourceText: text,
    variants: [{ language: "zh-CN", text, revision: 0, manual: true }],
  });
  // Bilingual dialogue on one selected subtitle track: test actual distinct glyphs.
  return { version: 1, language: "zh-CN", lines: [
    line("zh", "雨夜，等我。", .52, 1.5),
    line("en", "Wait here!", 1.70, 2.8),
  ] };
}
function grayFrames(path: string, frames?: number[]): Buffer {
  const selection = frames?.map((n) => `eq(n\\,${n})`).join("+");
  return ffmpeg(["-i", path, "-map", "0:v", ...(selection ? ["-vf", "select=" + selection] : []),
    "-fps_mode", "passthrough", "-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"]);
}
function brightMask(buffer: Buffer): Set<number> {
  const result = new Set<number>();
  for (let i = 0; i < buffer.length; i++) if (buffer[i]! > 175) result.add(i);
  return result;
}
describe("Phase 3 subtitle pixels and measured loudness delivery", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-字幕's-"));
    project = join(root, "project"); await mkdir(project);
    original = join(root, "black diagnostic.mov");
    const quietPath = join(root, "below loudness gate.mov");
    for (const [path, level] of [[original,.05], [quietPath,.000001]] as const) {
      // Non-musical engineering test tone only, not generated content/music.
      const expr = `${level}*sin(2*PI*1000*t)`;
      ffmpeg(["-f", "lavfi", "-i", `color=c=black:s=${width}x${height}:r=24:d=5`, "-f", "lavfi", "-i",
        `aevalsrc=${expr}|${expr}:s=48000:d=5:c=stereo`, "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-c:a", "pcm_f32le", path]);
    }
    const crestPath = join(root, "high crest-factor diagnostic.mov");
    const pulse = "if(lt(mod(t\\,0.5)\\,0.002)\\,0.8\\,0.04*sin(2*PI*1600*t))";
    ffmpeg(["-f", "lavfi", "-i", `color=c=black:s=${width}x${height}:r=24:d=5`, "-f", "lavfi", "-i",
      `aevalsrc=${pulse}|${pulse}:s=48000:d=5:c=stereo`, "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-c:a", "pcm_f32le", crestPath]);
    crest = await importMedia(crestPath, project, tools);
    source = await importMedia(original, project, tools);
    quiet = await importMedia(quietPath, project, tools);
    for (const entry of [source, quiet, crest]) inventory.set(entry.id, entry);
    expect((await stat(fontPath)).size).toBeGreaterThan(1000000);
  }, 30000);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("burns Chinese and English into actual delivery/preview pixels on identical frame boundaries, normalizes PCM and measures actual AAC", async () => {
    const plan = compileTimeline(doc()), subtitle = compileSubtitles(subtitles(), plan);
    expect(parseSrt(exportSrt(subtitle)).map((cue) => cue.text)).toEqual(["雨夜，等我。", "Wait here!"]);
    const options = { subtitles: { plan: subtitle, fontPath, fontName }, loudness: target };
    const path = join(root, "delivery.mp4");
    const result = await exportMp4(plan, asset, path, tools, undefined, options);
    expect(result.probe.video?.frameCount).toBe(96);
    expect(result.probe.audio?.durationTick).toBe(tick(4));
    const loudness = result.loudness!;
    expect(loudness.status).toBe("normalized");
    expect(loudness.before.integratedLufs!).toBeLessThan(-24);
    expect(Math.abs(loudness.normalizedPcm.integratedLufs! + 16)).toBeLessThan(1);
    expect(Math.abs(loudness.delivery.integratedLufs! + 16)).toBeLessThan(1);
    expect(loudness.delivery.truePeakDb!).toBeLessThanOrEqual(-1.5);
    expect(loudness.withinTargets).toBe(true);
    expect(loudness.normalizationType).toMatch(/linear|dynamic/);
    const frames = [12, 13, 35, 36, 40, 41, 67, 68]; // start ceil & half-open end, 24fps
    const expected = [false, true, true, false, false, true, true, false];
    const decoded = grayFrames(path, frames);
    const size = width * height;
    expect(decoded.length).toBe(size * frames.length);
    const maskByFrame = [];
    for (const [i, frame] of frames.entries()) {
      const preview = join(root, `frame-${frame}.png`);
      await previewFrame(plan, frame, asset, preview, tools, undefined, options);
      const a = brightMask(decoded.subarray(i * size, (i + 1) * size));
      const b = brightMask(grayFrames(preview));
      if (!expected[i]) { expect(a.size).toBe(0); expect(b.size).toBe(0); }
      else {
        expect(a.size).toBeGreaterThan(40); expect(b.size).toBeGreaterThan(40);
        for (const p of b) { expect(Math.floor(p / width)).toBeGreaterThan(height * .6); expect(Math.floor(p / width)).toBeLessThan(height - 10); }
        const intersection = [...a].filter((p) => b.has(p)).length;
        expect(intersection / (a.size + b.size - intersection)).toBeGreaterThan(.72);
      }
      maskByFrame.push(b);
    }
    expect(maskByFrame[1]).toEqual(maskByFrame[2]);
    expect(maskByFrame[5]).toEqual(maskByFrame[6]);
    expect(maskByFrame[1]).not.toEqual(maskByFrame[5]); // genuine distinct Chinese/English shapes
    expect(await readFile(asset(source.id))).toEqual(await readFile(original));

    // Same 4s total but a different source in-point is stale, even if dimensions match.
    const changed = compileTimeline(doc(source, 1));
    const stale = join(root, "stale.mp4");
    await expect(exportMp4(changed, asset, stale, tools, undefined, options)).rejects.toThrow("依据已失效");
    await expect(stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
  }, 60000);

  it("measures high-crest AAC candidates and preserves the decoded picture and source", async () => {
    const plan = compileTimeline(doc(crest));
    const unnormalized = join(root, "crest-original.mp4"), output = join(root, "crest-mastered.mp4");
    const originalBytes = await readFile(asset(crest.id));
    await exportMp4(plan, asset, unnormalized, tools);
    const result = await exportMp4(plan, asset, output, tools, undefined, { loudness: target });
    const report = result.loudness!;
    expect(report.status).toBe("normalized");
    expect(report.before.truePeakDb! - report.before.integratedLufs!).toBeGreaterThan(15);
    expect(report.attempts).toBeGreaterThanOrEqual(1);
    expect(report.attempts).toBeLessThanOrEqual(5);
    expect(report.delivery.truePeakDb!).toBeLessThanOrEqual(target.truePeakDb);
    expect(report.withinTargets).toBe(Math.abs(report.delivery.integratedLufs! - target.targetLufs) <= 1 &&
      report.normalizedPcm.truePeakDb! <= target.truePeakDb);
    expect(result.probe.audio?.durationTick).toBe(tick(4));
    expect(grayFrames(output, [0, 47, 95])).toEqual(grayFrames(unnormalized, [0, 47, 95]));
    expect(await readFile(asset(crest.id))).toEqual(originalBytes);
  }, 120000);

  it("leaves silent work master silent and refuses gated non-silent normalization", async () => {
    const silence = join(root, "silent.mp4");
    const result = await exportMp4(compileTimeline(doc(source, 0, true)), asset, silence, tools, undefined, { loudness: target });
    expect(result.loudness?.status).toBe("silent");
    expect(result.loudness?.before.integratedLufs).toBeNull();
    expect(result.loudness?.delivery.truePeakDb).toBeNull();
    expect(result.loudness?.withinTargets).toBe(false);
    const pcm = ffmpeg(["-i", silence, "-map", "0:a", "-f", "s16le", "pipe:1"]);
    expect(pcm.every((value) => value === 0)).toBe(true);
    const rejected = join(root, "not-amplified.mp4");
    await expect(exportMp4(compileTimeline(doc(quiet)), asset, rejected, tools, undefined, { loudness: target })).rejects.toThrow("测量门限");
    await expect(stat(rejected)).rejects.toMatchObject({ code: "ENOENT" });
  }, 60000);
});
