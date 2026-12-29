import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importMedia, probeMedia } from "../media";
import type { ImportedMedia, MediaTools } from "../media";
import { animaticBasis, renderAnimatic } from "./index";
import type { AnimaticInput } from "./index";

const tools: MediaTools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
let dir: string;
let project: string;
let red: ImportedMedia, blue: ImportedMedia, green: ImportedMedia;
const inventory = new Map<string, ImportedMedia>();
function ffmpeg(args: string[]): Buffer {
  const result = spawnSync(tools.ffmpegPath,
    ["-hide_banner", "-nostdin", "-v", "error", "-threads", "1", "-filter_threads", "1", ...args],
    { maxBuffer: 24 * 1024 * 1024, windowsHide: true });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
  return result.stdout;
}
function pathFor(id: string): string {
  const entry = inventory.get(id);
  if (!entry) throw new Error("missing reference");
  return join(project, entry.relativePath);
}
function input(): AnimaticInput {
  const ref = (asset: ImportedMedia) => ({ assetId: asset.id, sha256: asset.sha256 });
  return {
    frameRate: { num: 30000, den: 1001 }, width: 320, height: 180,
    shots: [
      { sceneId: "scene-a", shotId: "a1", durationTick: 8008 * 12, reference: ref(red), dialogue: [{ speakerId: "hero", text: "先在这里等。" }] },
      { sceneId: "scene-a", shotId: "a2", durationTick: 8008 * 8, dialogue: [] },
      { sceneId: "scene-b", shotId: "b1", durationTick: 8008 * 10, reference: ref(blue), dialogue: [{ speakerId: "hero", text: "到站了" }] },
      { sceneId: "scene-b", shotId: "b2", durationTick: 8008 * 6, reference: ref(green), dialogue: [] },
    ],
  };
}
describe("Phase 1 animatic real media evidence", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "aivora-animatic-"));
    project = join(dir, "project"); await mkdir(project);
    const png = join(dir, "红 reference.png"), jpg = join(dir, "蓝 reference.jpg"), mp4 = join(dir, "绿 reference.mp4");
    ffmpeg(["-f", "lavfi", "-i", "color=c=red:s=100x100", "-frames:v", "1", "-c:v", "png", "-threads", "1", png]);
    ffmpeg(["-f", "lavfi", "-i", "color=c=blue:s=100x100", "-frames:v", "1", "-c:v", "mjpeg", "-threads", "1", jpg]);
    ffmpeg(["-f", "lavfi", "-i", "color=c=lime:s=100x100:r=30:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", mp4]);
    red = await importMedia(png, project, tools); blue = await importMedia(jpg, project, tools); green = await importMedia(mp4, project, tools);
    for (const asset of [red, blue, green]) inventory.set(asset.id, asset);
    expect(red.kind).toBe("image"); expect(blue.kind).toBe("image");
    expect(red.probe.image).toMatchObject({ width: 100, height: 100 });
    expect(blue.durationTick).toBe(0); expect(green.kind).toBe("video");
    expect(await readFile(pathFor(red.id))).toEqual(await readFile(png));
    expect(await readFile(pathFor(blue.id))).toEqual(await readFile(jpg));
  });
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  it("plays ordered four shots across two scenes, hard cuts, honest silent placeholders", async () => {
    const plan = input();
    const capturedBasis = animaticBasis(plan);
    const path = join(dir, "animatic.mp4");
    let edited = false;
    const result = await renderAnimatic(plan, (id) => {
      if (!edited) {
        edited = true;
        plan.shots[0]!.durationTick += 8008;
        plan.shots[0]!.dialogue[0]!.text = "改过的对白";
      }
      return pathFor(id);
    }, path, tools);
    expect(result.basisDigest).toBe(capturedBasis);
    expect(result.basisDigest).not.toBe(animaticBasis(plan));
    expect(result.shots.map((s) => [s.sceneId, s.shotId, s.visual, s.timelineStartTick / 8008, s.timelineEndTick / 8008])).toEqual([
      ["scene-a", "a1", "reference", 0, 12], ["scene-a", "a2", "placeholder", 12, 20],
      ["scene-b", "b1", "reference", 20, 30], ["scene-b", "b2", "reference", 30, 36],
    ]);
    expect(result.shots[0]!.dialogue[0]!.text).toBe("先在这里等。");
    expect(result.audio).toBe("silent-planned-dialogue");
    expect(result.probe.video?.frameCount).toBe(36);
    expect(result.probe.durationTick).toBe(36 * 8008);
    expect(result.probe.audio?.durationTick).toBe(Math.ceil(36 * 8008 / 5) * 5);
    const raw = ffmpeg(["-i", path, "-map", "0:v", "-vf", "crop=2:2:159:100", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]);
    expect(raw.length).toBe(36 * 12);
    for (const [frame, dominant] of [[0,0],[11,0],[20,2],[29,2],[30,1],[35,1]] as const) {
      const rgb = raw.subarray(frame * 12, frame * 12 + 3);
      expect(rgb[dominant]).toBeGreaterThan(200);
      for (const index of [0,1,2]) if (index !== dominant) expect(rgb[index]).toBeLessThan(40);
    }
    for (const frame of [12,19]) {
      const rgb = raw.subarray(frame * 12, frame * 12 + 3);
      expect(Math.max(...rgb)).toBeLessThan(90);
      expect(Math.min(...rgb)).toBeGreaterThan(20);
    }
    const pcm = ffmpeg(["-i", path, "-map", "0:a", "-f", "s16le", "pipe:1"]);
    expect(pcm.every((value) => value === 0)).toBe(true);
    const old = await readFile(path);
    await expect(renderAnimatic(plan, pathFor, path, tools)).rejects.toThrow("已存在");
    expect(await readFile(path)).toEqual(old);
    const current = await renderAnimatic(plan, pathFor, join(dir, "animatic-edited.mp4"), tools);
    expect(current.probe.video?.frameCount).toBe(37);
    expect(current.basisDigest).toBe(animaticBasis(plan));
    expect(await readFile(path)).toEqual(old);
  }, 60_000);

  it("rejects changed reference during a job and publishes no candidate", async () => {
    const plan = input();
    const path = join(dir, "stale.mp4");
    let redReads = 0;
    await expect(renderAnimatic(plan, (id) => id === red.id && ++redReads > 1 ? pathFor(blue.id) : pathFor(id),
      path, tools)).rejects.toThrow("参考素材已改变");
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await probeMedia(pathFor(red.id), tools)).kind).toBe("image");
    const unaligned = input(); unaligned.shots[0]!.durationTick++;
    expect(() => animaticBasis(unaligned)).toThrow("精确对齐");
  }, 30_000);
});
