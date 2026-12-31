import { copyFile, mkdtemp, mkdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTimeline } from "../timeline";
import { compileOverlay } from "../overlay";
import { compileSubtitles, type SubtitleDocument } from "../subtitles";
import { exportMp4, importMedia, previewFrame, renderPcm, type ImportedMedia, type MediaTools } from "./index";
import { localInputOptions, WAVE_INPUT_OPTIONS } from "./wave-input";
import { LOCAL_INPUT_OPTIONS } from "./process";
import { probeMedia } from "./probe";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
const width = 640, height = 360;
let root: string, project: string;
let a: ImportedMedia, b: ImportedMedia, overlaySource: ImportedMedia, marker: ImportedMedia;
const inventory = new Map<string, ImportedMedia>();
function ffmpeg(args: string[]): Buffer {
  const result = spawnSync(tools.ffmpegPath, ["-hide_banner", "-nostdin", "-v", "error",
    "-threads", "1", "-filter_threads", "1", ...args], { maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
  return result.stdout;
}
function pathFor(id: string): string {
  const entry = inventory.get(id);
  if (!entry) throw new Error("missing finishing fixture");
  return join(project, entry.relativePath);
}
function plan() {
  return compileTimeline({ version: 1, frameRate: { num: 30, den: 1 }, width, height, audioMode: "mixed",
    tracks: [{ id: "v", kind: "video", clips: [
      { id: "a", assetId: a.id, sourceInTick: 0, sourceOutTick: 480000, timelineStartTick: 0,
        audio: { participation: "clean-ambient", gain: 1 } },
      { id: "b", assetId: b.id, sourceInTick: 120000, sourceOutTick: 600000, timelineStartTick: 480000,
        audio: { participation: "clean-ambient", gain: 1 }, transitionIn: { kind: "dissolve", leftClipId: "a", frames: 4 } },
    ] }, { id: "voice", kind: "audio", clips: [{ id: "independent", assetId: marker.id, sourceInTick: 0,
      sourceOutTick: 5000, timelineStartTick: 479975, audioRole: "dialogue", gain: 1 }] }] });
}
function renderOptions(p: ReturnType<typeof plan>) {
  const text = (id: string, media: ImportedMedia, clip: string, start: number, end: number, value: string) => ({
    id, beatId: id, shotId: clip, originClipId: clip, videoAssetId: media.id, sourceInTick: start, sourceOutTick: end,
    sourceText: value, variants: [{ language: "zh-CN", text: value, revision: 0, manual: true }],
  });
  const doc: SubtitleDocument = { version: 1, language: "zh-CN", lines: [
    text("left", a, "a", 440000, 480000, "别挡字幕。"),
    text("right", b, "b", 120000, 216000, "继续往前走。"),
  ] };
  return { overlay: compileOverlay({ version: 1, clips: [{
    id: "red-pip", assetId: overlaySource.id, sha256: overlaySource.sha256, kind: "video",
    sourceInTick: 0, sourceOutTick: 96000, timelineStartTick: 432000, timelineEndTick: 528000,
    width: 1, height: .5, keyframes: [{ frameOffset: 0, x: 0, y: .5, opacity: 1 }],
  }] }, p), subtitles: { plan: compileSubtitles(doc,p), fontName: "Noto Sans CJK SC",
    fontPath: resolve("resources/fonts/NotoSansCJK-Regular.ttc") } };
}
function decodedFrames(path: string, frames: number[], pix: "rgb24" | "yuv420p"): Buffer {
  const selection = frames.map((n) => `eq(n\\,${n})`).join("+");
  return ffmpeg(["-i", path, "-map", "0:v", ...(frames.length ? ["-vf", "select="+selection] : []),
    "-fps_mode", "passthrough", "-pix_fmt", pix, "-f", "rawvideo", "pipe:1"]);
}
function pcm(path: string): Buffer {
  return ffmpeg([...(path.endsWith(".wav") ? ["-f", "wav"] : []), "-i", path, "-map", "0:a", "-c:a", "pcm_f32le", "-ar", "48000", "-ac", "2", "-f", "f32le", "pipe:1"]);
}
function mask(buffer: Buffer): Set<number> {
  const result = new Set<number>();
  for (let i = Math.floor(height*.5)*width; i < width*height; i++) {
    const off = i*3;
    if (buffer[off]! > 200 && buffer[off+1]! > 200 && buffer[off+2]! > 200) result.add(i);
  }
  return result;
}
function red(buffer: Buffer): boolean {
  const off = (200*width+10)*3;
  return buffer[off]! > 200 && buffer[off+1]! < 40 && buffer[off+2]! < 40;
}

describe("single production graph: dissolve → V2 → actual subtitles → AAC", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-overlay-integrated-"));
    project = join(root, "project"); await mkdir(project);
    const ap = join(root, "a.mov"), bp = join(root, "b.mov"), op = join(root, "overlay-with-audio.mov"), mp = join(root, "marker.wav");
    for (const [path,base,level] of [[ap,20,.08],[bp,120,.12]] as const) {
      const tone = `${level}*sin(2*PI*1000*t)`;
      ffmpeg(["-f", "lavfi", "-i", `nullsrc=s=64x36:r=30:d=3,geq=lum=${base}+mod(N\\,30)*2:cb=128:cr=128`,
        "-f", "lavfi", "-i", `aevalsrc=${tone}|${tone}:s=48000:d=3:c=stereo`, "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", "-c:a", "pcm_f32le", path]);
    }
    // Source overlay intentionally has audio, which must never be mapped.
    ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=64x18:r=30:d=1", "-f", "lavfi", "-i",
      "aevalsrc=0.7|0.7:s=48000:d=1:c=stereo", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "pcm_f32le", op]);
    ffmpeg(["-f", "lavfi", "-i", "aevalsrc=if(between(n\\,5\\,104)\\,0.4\\,0)|if(between(n\\,5\\,104)\\,0.4\\,0):s=48000:d=1:c=stereo", "-c:a", "pcm_f32le", mp]);
    a = await importMedia(ap, project, tools); b = await importMedia(bp, project, tools);
    overlaySource = await importMedia(op, project, tools); marker = await importMedia(mp, project, tools);
    for (const entry of [a,b,overlaySource,marker]) inventory.set(entry.id, entry);
  }, 30000);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("reads WAVE content without trusting a renamed MOV or changing its stream selection", async () => {
    const movie = join(root, "wrong-name.wav"), wave = join(root, "no-extension");
    await copyFile(pathFor(a.id), movie);
    await copyFile(pathFor(marker.id), wave);
    expect(await localInputOptions(movie)).toEqual(LOCAL_INPUT_OPTIONS);
    expect(await localInputOptions(wave)).toEqual(WAVE_INPUT_OPTIONS);
    expect((await probeMedia(movie, tools)).kind).toBe("video");
    expect(await probeMedia(wave, tools)).toMatchObject({ kind: "audio", container: "wav", audio: { codec: "pcm_f32le" } });
  });

  it("single export decodes true transition and overlay pixels with subtitles above V2; AAC equals audio-only control", async () => {
    const p = plan(), options = renderOptions(p);
    expect(options.subtitles.plan.cues).toHaveLength(2);
    const path = join(root,"combined.mp4");
    const result = await exportMp4(p,pathFor,path,tools,undefined,options);
    expect(result.probe.video?.frameCount).toBe(120);
    expect(result.probe.durationTick).toBe(960000);
    expect(result.probe.audio?.durationTick).toBe(960000);
    const frames = [53,54,56,57,58,59,60,65,66];
    const expected = [66,68,72,97,122,148,150,160,162];
    const video = decodedFrames(path,frames,"yuv420p"), rgb = decodedFrames(path,frames,"rgb24");
    const yPitch = width*height*3/2, rPitch = width*height*3;
    expect(video.length).toBe(frames.length*yPitch);
    for (const [i,frame] of frames.entries()) {
      expect(Math.abs(video[i*yPitch+width*10+10]! - expected[i]!)).toBeLessThanOrEqual(3);
      const rendered = rgb.subarray(i*rPitch,(i+1)*rPitch);
      expect(red(rendered)).toBe(frame >= 54 && frame < 66);
      if ([54,57,59,60,66].includes(frame)) {
        const png = join(root,`settled-${frame}.png`);
        await previewFrame(p,frame,pathFor,png,tools,undefined,options);
        const previewY = decodedFrames(png,[],"yuv420p"), previewRgb = decodedFrames(png,[],"rgb24");
        expect(Math.abs(previewY[width*10+10]! - expected[i]!)).toBeLessThanOrEqual(3);
        expect(red(previewRgb)).toBe(frame >= 54 && frame < 66);
        if (frame >= 55) {
          const aMask = mask(rendered), bMask = mask(previewRgb);
          expect(aMask.size).toBeGreaterThan(40); expect(bMask.size).toBeGreaterThan(40);
          const overlap = [...aMask].filter((v) => bMask.has(v)).length;
          expect(overlap/(aMask.size+bMask.size-overlap)).toBeGreaterThan(.65);
        }
      }
    }
    const control = join(root,"without-overlay-subtitle.mp4");
    await exportMp4(p,pathFor,control,tools);
    // Same audio graph, despite shifted FFmpeg input indexes and V2 source audio.
    expect(pcm(path)).toEqual(pcm(control));
    const master = join(root,"master.wav");
    const working = await renderPcm(p,pathFor,master,tools);
    expect(working.probe).toMatchObject({ container: "wav", audio: { codec: "pcm_f32le", sampleRate: 48000, channels: 2, durationTick: 960000 } });
    const raw = pcm(master);
    expect(raw.length).toBe(192000*8);
    expect(raw.readFloatLE(94428*8)).toBeCloseTo(.08,5);
    expect(raw.readFloatLE(96000*8)).toBeCloseTo(.4,5);
    expect(raw.readFloatLE(96012*8)).toBeCloseTo(.52,5);
    expect(raw.readFloatLE(96100*8)).toBeCloseTo(.06,5);
  }, 60000);

  it("same finishing graph with explicit two-pass loudness checks the shifted master input", async () => {
    const p = plan(), options = renderOptions(p);
    const target = { targetLufs: -16, truePeakDb: -1.5, lra: 7 };
    const path = join(root,"combined-normalized.mp4"), control = join(root,"normalized-control.mp4");
    const result = await exportMp4(p,pathFor,path,tools,undefined,{ ...options,loudness:target });
    const base = await exportMp4(p,pathFor,control,tools,undefined,{ loudness:target });
    expect(result.loudness?.status).toBe("normalized");
    expect(result.loudness).toEqual(base.loudness);
    expect(pcm(path)).toEqual(pcm(control));
    expect(result.probe.video?.frameCount).toBe(120);
    expect(result.probe.audio?.durationTick).toBe(960000);
    const selected = decodedFrames(path,[57],"rgb24");
    expect(red(selected)).toBe(true); expect(mask(selected).size).toBeGreaterThan(40);
    const stale = renderOptions(p); stale.overlay.document.clips[0]!.keyframes[0]!.opacity = .5;
    const rejected = join(root,"stale-overlay.mp4");
    await expect(exportMp4(p,pathFor,rejected,tools,undefined,stale)).rejects.toThrow("依据已失效");
    await expect(stat(rejected)).rejects.toMatchObject({code:"ENOENT"});
  }, 60000);
});
