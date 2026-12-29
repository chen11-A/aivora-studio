import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTimeline, type TimelineDocument } from "../timeline";
import { importMedia, type ImportedMedia, type MediaTools } from "../media";
import { compileOverlay, sampleOverlayFrame, type OverlayDocument } from "./domain";
import { renderOverlayFrame, renderOverlayMp4 } from "./render";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
let root: string, project: string, base: string, basePng: string, stillOriginal: string;
let still: ImportedMedia, video: ImportedMedia;
const inventory = new Map<string, ImportedMedia>();
function ffmpeg(args: string[]): Buffer {
  const result = spawnSync(tools.ffmpegPath, ["-hide_banner", "-nostdin", "-v", "error",
    "-threads", "1", "-filter_threads", "1", ...args], { maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
  return result.stdout;
}
function assetPath(id: string): string {
  const entry = inventory.get(id);
  if (!entry) throw new Error("missing overlay fixture");
  return join(project, entry.relativePath);
}
function masterDoc(inTick = 0): TimelineDocument {
  return { version: 1, frameRate: { num: 30, den: 1 }, width: 64, height: 64, audioMode: "native",
    tracks: [{ id: "v1", kind: "video", clips: [{ id: "base", assetId: "base", sourceInTick: inTick,
      sourceOutTick: inTick + 96000, timelineStartTick: 0 }] }] };
}
function document(): OverlayDocument {
  return { version: 1, clips: [
    { id: "still", assetId: still.id, sha256: still.sha256, kind: "still", sourceInTick: 0, sourceOutTick: 0,
      timelineStartTick: 16000, timelineEndTick: 48000, width: .5, height: .5,
      keyframes: [{ frameOffset: 0, x: 0, y: .25, opacity: 1 }, { frameOffset: 3, x: .5, y: .25, opacity: 0 }] },
    { id: "moving", assetId: video.id, sha256: video.sha256, kind: "video", sourceInTick: 12500, sourceOutTick: 44500,
      timelineStartTick: 48000, timelineEndTick: 80000, width: .5, height: .5,
      keyframes: [{ frameOffset: 0, x: .5, y: 0, opacity: 1 }] },
  ] };
}
function rgb(path: string): Buffer {
  return ffmpeg(["-i", path, "-map", "0:v", "-fps_mode", "passthrough", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
}
function gray(path: string): Buffer {
  return ffmpeg(["-i", path, "-map", "0:v", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]);
}
function pcm(path: string): Buffer {
  return ffmpeg(["-i", path, "-map", "0:a", "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"]);
}
function mask(buffer: Buffer): Set<number> {
  const result = new Set<number>();
  for (let i = 0; i < buffer.length; i += 3) if (buffer[i]! > 24 && buffer[i]! > buffer[i+1]! + 20 && buffer[i]! > buffer[i+2]! + 20) result.add(i / 3);
  return result;
}
function pixel(buffer: Buffer, x: number, y: number): number { return buffer[(y * 64 + x) * 3]!; }

describe("actual V2 PIP/transparent overlay composition", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "aivora-overlay-"));
    project = join(root, "project"); await mkdir(project);
    base = join(root, "base.mp4"); basePng = join(root, "base.png");
    stillOriginal = join(root, "alpha still.png");
    const videoOriginal = join(root, "video overlay.mov");
    // Original diagnostic visual IDs and non-musical markers; no generated content.
    ffmpeg(["-f", "lavfi", "-i", "color=c=black:s=64x64:r=30:d=0.4",
      "-f", "lavfi", "-i", "aevalsrc=if(between(n\\,400\\,499)\\,0.2\\,0)|if(between(n\\,400\\,499)\\,0.2\\,0):s=48000:d=0.4:c=stereo",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "30", "-fps_mode", "cfr", "-enc_time_base:v", "1/30",
      "-video_track_timescale", "240000", "-movie_timescale", "240000", "-c:a", "aac", "-ar", "48000", "-ac", "2", base]);
    ffmpeg(["-i", base, "-frames:v", "1", "-an", "-c:v", "png", "-threads", "1", basePng]);
    ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=32x16", "-vf", "format=rgba,colorchannelmixer=aa=0.5",
      "-frames:v", "1", "-c:v", "png", "-threads", "1", stillOriginal]);
    ffmpeg(["-f", "lavfi", "-i", "nullsrc=s=32x32:r=24:d=1,geq=lum=40+N*6:cb=128:cr=128",
      "-f", "lavfi", "-i", "aevalsrc=0.5|0.5:s=48000:d=1:c=stereo",
      "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", "-c:a", "pcm_f32le", videoOriginal]);
    still = await importMedia(stillOriginal, project, tools);
    video = await importMedia(videoOriginal, project, tools);
    for (const entry of [still, video]) inventory.set(entry.id, entry);
  }, 30000);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it("uses normalized contain fit, keyframed position/alpha and actual VFR-free video frame sampling; preview matches export and ignores overlay audio", async () => {
    const plan = compileTimeline(masterDoc()), overlay = compileOverlay(document(), plan);
    expect([1,2,3,4,5,6,9,10].map((frame) => {
      const s = sampleOverlayFrame(overlay, frame); return s ? [s.clipId, s.x, s.y, s.opacityByte, s.sourceTick] : null;
    })).toEqual([null, ["still",0,16,255,0], ["still",10,16,170,0], ["still",20,16,85,0],
      ["still",32,16,0,0], ["moving",32,0,255,12500], ["moving",32,0,255,36500], null]);
    const output = join(root, "composite.mp4");
    const result = await renderOverlayMp4(base, plan, overlay, assetPath, output, tools);
    expect(result.probe.video?.frameCount).toBe(12);
    expect(result.probe.durationTick).toBe(96000);
    expect(pcm(output)).toEqual(pcm(base)); // no overlay audio, exact copied decoded AAC
    const decoded = rgb(output), size = 64 * 64 * 3;
    expect(decoded.length).toBe(size * 12);
    const reds: number[] = [];
    for (const frame of [1,2,3,4,5,6,7,8,9,10]) {
      const image = join(root, `preview-${frame}.png`);
      await renderOverlayFrame(basePng, plan, overlay, frame, assetPath, image, tools);
      const a = decoded.subarray(frame * size, (frame + 1) * size), b = rgb(image);
      const ma = mask(a), mb = mask(b);
      if (frame >= 2 && frame <= 4) {
        const sample = sampleOverlayFrame(overlay, frame)!;
        const x = sample.x + 16, y = 32;
        reds.push(pixel(a, x, y)); expect(ma.size).toBeGreaterThan(300); expect(mb.size).toBeGreaterThan(300);
        expect(Math.abs(pixel(a,x,y) - pixel(b,x,y))).toBeLessThan(12);
        const intersection = [...ma].filter((p) => mb.has(p)).length;
        expect(intersection / (ma.size + mb.size - intersection)).toBeGreaterThan(.8);
        // Contain fit: 32×16 source centered in 32×32 transparent box.
        expect(pixel(b, x, 18)).toBeLessThan(8);
      } else { expect(ma.size).toBe(0); expect(mb.size).toBe(0); }
      if (frame >= 6 && frame <= 9) {
        expect(Math.abs(pixel(a,48,16) - pixel(b,48,16))).toBeLessThan(8);
        expect(pixel(b,4,16)).toBeLessThan(8);
      }
    }
    expect(reds[0]!).toBeGreaterThan(110); expect(reds[1]!).toBeLessThan(reds[0]! - 20);
    expect(reds[2]!).toBeLessThan(reds[1]! - 20);
    const luma = gray(output), pitch = 64 * 64 * 3 / 2;
    for (const [index,id] of [1,2,2,3].entries()) {
      expect(Math.abs(luma[(6+index)*pitch+16*64+48]! - (40+id*6))).toBeLessThanOrEqual(3);
    }
    expect(await readFile(assetPath(still.id))).toEqual(await readFile(stillOriginal));
    const old = await readFile(output);
    await expect(renderOverlayMp4(base, plan, overlay, assetPath, output, tools)).rejects.toThrow("已存在");
    expect(await readFile(output)).toEqual(old);
  }, 60000);

  it("rejects stale source, stale timeline, overlap and unsupported effect attributes without publishing", async () => {
    const plan = compileTimeline(masterDoc()), overlay = compileOverlay(document(), plan);
    const stale = join(root, "stale-source.mp4");
    let reads = 0;
    await expect(renderOverlayMp4(base, plan, overlay, (id) => id === still.id && ++reads > 1 ? assetPath(video.id) : assetPath(id),
      stale, tools)).rejects.toThrow("素材已改变");
    await expect(stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
    const changed = compileTimeline(masterDoc(8000)), invalid = join(root, "stale-plan.png");
    await expect(renderOverlayFrame(basePng, changed, overlay, 2, assetPath, invalid, tools)).rejects.toThrow("依据已失效");
    await expect(stat(invalid)).rejects.toMatchObject({ code: "ENOENT" });
    const conflict = document(); conflict.clips[1]!.timelineStartTick -= 8000; conflict.clips[1]!.timelineEndTick -= 8000;
    expect(() => compileOverlay(conflict, plan)).toThrow("不重叠");
    const unsupported = document();
    Object.assign(unsupported.clips[0]!, { rotation: 45 });
    expect(() => compileOverlay(unsupported, plan)).toThrow("未支持");
  }, 30000);
});
