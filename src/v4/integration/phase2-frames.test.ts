import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createProject, openProject, type ProjectRepository, type ProjectCommand } from "../core";
import { appendVideoClip, compileTimeline, frameToTick, mapVideoFrame, sourceFrameAtTick, splitVideoClip, trimClip, type TimelineDocument } from "../timeline";
import { sampleStageFrame, type SceneStage, type StageBinding } from "../stage";
import { exportMp4, importMedia, previewFrame, renderPcm, type MediaTools } from "../media";

const tools: MediaTools = { ffmpegPath: process.env.AIVORA_V4_FFMPEG ?? "ffmpeg", ffprobePath: process.env.AIVORA_V4_FFPROBE ?? "ffprobe" };
const rate = { num: 30, den: 1 };
const width = 160, height = 90;
const frameTick = (frame: number) => frameToTick(frame, rate);
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
function ffmpeg(args: string[], input?: Buffer): Buffer {
  return execFileSync(tools.ffmpegPath, ["-hide_banner", "-loglevel", "error", ...args], { input, maxBuffer: 8 * 1024 * 1024 });
}
// Actual per-frame pixel-coded index, losslessly readable without platform fonts.
// 12 binary columns: 3 source bits + 9 frame bits. White indicates one.
function source(path: string, fps: number, id: number) {
  const count = fps * 10;
  const pixels = Buffer.alloc(width * height * 3 * count, 20);
  for (let frame = 0; frame < count; frame++) {
    const code = id * 512 + frame;
    for (let bit = 0; bit < 12; bit++) {
      const x = 16 + bit * 10;
      const brightness = code & (1 << bit) ? 240 : 16;
      for (let y = 36; y < 54; y++) {
        const at = (frame * width * height + y * width + x) * 3;
        pixels.fill(brightness, at, at + 24);
      }
    }
  }
  ffmpeg(["-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${width}x${height}`, "-r", String(fps), "-i", "pipe:0",
    "-c:v", "libx264", "-threads", "1", "-crf", "0", "-pix_fmt", "yuv420p", path], pixels);
}
function codes(path: string): number[] {
  const rows = ffmpeg(["-i", path, "-map", "0:v", "-vf", "crop=160:2:0:44", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]);
  const stride = width * 2 * 3;
  expect(rows.length % stride).toBe(0);
  return Array.from({ length: rows.length / stride }, (_, n) => {
    let code = 0;
    for (let bit = 0; bit < 12; bit++) if (rows[n * stride + (20 + bit * 10) * 3]! > 128) code |= 1 << bit;
    return code;
  });
}
function command(repo: ProjectRepository<TimelineDocument>, command: ProjectCommand<TimelineDocument>) {
  return repo.execute({ command, operationId: randomUUID(), expectedRevision: repo.snapshot().revision });
}

describe("Phase 2 sixty-second eight-shot decoded frame oracle", () => {
  it("asserts all 1,800 decoded identities and both sides of seven cuts; trim, preview, undo and reopen share the same mapping", async () => {
    const root = mkdtempSync(join(tmpdir(), "v4-p2-frames-"));
    const dir = join(root, "project");
    let repo: ProjectRepository<TimelineDocument> | undefined;
    try {
      const a = join(root, "A24.mp4"), b = join(root, "B30.mp4");
      source(a, 24, 1); source(b, 30, 2);
      const original = [sha(a), sha(b)];
      const blank: TimelineDocument = { version: 1, frameRate: rate, width, height, audioMode: "tracks", tracks: [] };
      const story = "演员穿过走廊。";
      repo = createProject(dir, { title: "60 秒八镜", scriptText: story, timeline: blank,
        episodes: [{ id: "e1", title: "第一集" }], scenes: [{ id: "scene1", episodeId: "e1", title: "走廊" }],
        shots: Array.from({ length: 8 }, (_, i) => ({ id: `s${i + 1}`, sceneId: "scene1", title: `镜头 ${i + 1}` })) });
      command(repo, { type: "setFilmOutline", outline: { id: "outline", scriptRevision: repo.snapshot().film.scriptRevision,
        entities: [{ id: "actor", kind: "character", name: "演员" }],
        scenes: [{ id: "scene1", episodeId: "e1", title: "走廊" }],
        beats: [{ id: "beat", sceneId: "scene1", kind: "action", text: story,
          sourceStart: 0, sourceEnd: story.length, characterIds: ["actor"] }] } });
      const assets = [await importMedia(a, dir, tools), await importMedia(b, dir, tools)];
      for (const asset of assets) command(repo, { type: "addAsset", asset });
      let timeline = blank;
      for (let i = 0; i < 8; i++) {
        const n = i % 2;
        const sourceIn = frameTick(15 + (i % 3) * 3);
        timeline = appendVideoClip(timeline, "v1", { id: `s${i + 1}`, assetId: assets[n]!.id, sourceInTick: sourceIn, sourceOutTick: sourceIn + frameTick(225) });
      }
      const sound = join(root, "marker.wav");
      ffmpeg(["-f", "lavfi", "-i", "aevalsrc=if(between(n\\,4800\\,4820)\\,0.4\\,0):s=48000:d=1", "-c:a", "pcm_s16le", sound]);
      const audio = await importMedia(sound, dir, tools);
      command(repo, { type: "addAsset", asset: audio });
      timeline = { ...timeline, tracks: [...timeline.tracks, { id: "audio", kind: "audio", clips: [{ id: "marker", assetId: audio.id,
        sourceInTick: 0, sourceOutTick: 240000, timelineStartTick: 0 }] }] };
      const saved = command(repo, { type: "replaceTimeline", timeline });
      const plan = compileTimeline(saved.timeline);
      expect(plan.totalFrames).toBe(1800);
      expect(plan.totalTicks).toBe(60 * 240000);
      const stage: SceneStage = { sceneId: "scene1", durationTick: plan.totalTicks,
        objects: [{ id: "proxy", entityId: "actor", shape: "capsule", size: [0.6, 1.8, 0.6], keyframes: [
          { tick: 0, position: [0, 0.9, 0], rotation: [0, 0, 0] },
          { tick: plan.totalTicks, position: [60, 0.9, 0], rotation: [0, Math.PI, 0] },
        ] }],
        landmarks: [{ id: "marker", name: "地标", position: [0,0,0], size: [1,1,1] }],
        cameras: [{ id: "cam", name: "机位", fov: 50, keyframes: [
          { tick: 0, position: [0,2,6], target: [0,0,0] },
          { tick: plan.totalTicks, position: [60,2,6], target: [60,0,0] },
        ] }],
      };
      const bindings: StageBinding[] = plan.videoSpans.map(span => ({ clipId: span.clipId, assetId: span.assetId, shotId: span.clipId,
        sceneId: "scene1", cameraId: "cam", sourceInTick: span.sourceInTick, sourceOutTick: span.sourceOutTick,
        performanceInTick: span.timelineStartTick, performanceOutTick: span.timelineEndTick }));
      const staged = command(repo, { type: "setSceneStage", stage, bindings });
      expect(staged.timeline).toEqual(saved.timeline);
      const resolveAsset = (id: string) => repo!.resolveAssetPath(id);
      const output = join(root, "eight.mp4");
      const rendered = await exportMp4(plan, resolveAsset, output, tools);
      expect(rendered.probe.video?.frameCount).toBe(1800);
      const decoded = codes(output);
      const expected = Array.from({ length: plan.totalFrames }, (_, f) => {
        const mapping = mapVideoFrame(plan, f)!;
        const n = assets.findIndex(asset => asset.id === mapping.span.assetId);
        return (n + 1) * 512 + sourceFrameAtTick(mapping.sourceTick, { num: n === 0 ? 24 : 30, den: 1 });
      });
      expect(decoded).toEqual(expected);
      for (let frame = 0; frame < decoded.length; frame++) {
        const sampled = sampleStageFrame(staged.stage, plan, frame)!;
        expect(sampled.sourceTick).toBe(mapVideoFrame(plan, frame)!.sourceTick);
        expect(sampled.performanceTick).toBe(frameTick(frame));
        expect(sampled.camera.position[0]).toBeCloseTo(frame / 30, 8);
        expect(sampled.objects[0]?.position[0]).toBeCloseTo(frame / 30, 8);
      }
      const pcmBefore = join(root, "before-stage.wav");
      await renderPcm(plan, resolveAsset, pcmBefore, tools);
      const pcmDigest = sha(pcmBefore);
      const marker = ffmpeg(["-i", pcmBefore, "-map", "0:a", "-t", "0.2", "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"]);
      expect(marker.readFloatLE(4799 * 8)).toBeCloseTo(0, 6);
      expect(Math.abs(marker.readFloatLE(4800 * 8))).toBeGreaterThan(0.1);
      expect(marker.readFloatLE(4821 * 8)).toBeCloseTo(0, 6);
      const changedStage: SceneStage = { ...stage, cameras: stage.cameras.map(cam => ({ ...cam, fov: 60 })) };
      const stageEdit = command(repo, { type: "setSceneStage", stage: changedStage });
      expect(stageEdit.timeline).toEqual(saved.timeline);
      expect(stageEdit.assets).toEqual(staged.assets);
      expect(sampleStageFrame(stageEdit.stage, plan, 900)?.camera.fov).toBe(60);
      const pcmAfter = join(root, "after-stage.wav");
      await renderPcm(compileTimeline(stageEdit.timeline), resolveAsset, pcmAfter, tools);
      expect(sha(pcmAfter)).toBe(pcmDigest);
      const stageUndo = repo.undo(stageEdit.revision, randomUUID());
      expect(sampleStageFrame(stageUndo.stage, plan, 900)?.camera.fov).toBe(50);
      expect(stageUndo.timeline).toEqual(saved.timeline);
      for (let seam = 1; seam < 8; seam++) {
        for (const frame of [seam * 225 - 1, seam * 225]) {
          const preview = join(root, `preview-${frame}.png`);
          await previewFrame(plan, frame, resolveAsset, preview, tools);
          expect(codes(preview)).toEqual([expected[frame]!]);
        }
      }
      const split = command(repo, { type: "replaceTimeline", timeline: splitVideoClip(timeline, "v1", "s1", 100, "s1-split") });
      const splitPlan = compileTimeline(split.timeline);
      expect(splitPlan.totalFrames).toBe(plan.totalFrames);
      for (const frame of [99, 100, 101, 224]) {
        expect(sampleStageFrame(split.stage, splitPlan, frame)?.performanceTick).toBe(frameTick(frame));
        expect(mapVideoFrame(splitPlan, frame)?.sourceTick).toBe(mapVideoFrame(plan, frame)?.sourceTick);
      }
      expect(repo.undo(split.revision, randomUUID()).timeline).toEqual(saved.timeline);
      const changed = command(repo, { type: "replaceTimeline", timeline: trimClip(timeline, "v1", "s2", frameTick(30), frameTick(210)) });
      const edited = compileTimeline(changed.timeline);
      expect(edited.totalFrames).toBeLessThan(1800);
      expect(edited.videoSpans[2]?.assetId).toBe(plan.videoSpans[2]?.assetId);
      expect(edited.videoSpans[2]?.sourceInTick).toBe(plan.videoSpans[2]?.sourceInTick);
      const afterRipple = edited.videoSpans[2]!;
      expect(sampleStageFrame(changed.stage, edited, afterRipple.outputStartFrame)?.performanceTick).toBe(plan.videoSpans[2]?.timelineStartTick);
      expect(edited.audioSpans).toEqual(plan.audioSpans);
      expect(repo.undo(changed.revision, randomUUID()).timeline).toEqual(saved.timeline);
      repo.close(); repo = undefined;
      repo = openProject(dir);
      expect(compileTimeline(repo.snapshot().timeline)).toEqual(plan);
      expect(sampleStageFrame(repo.snapshot().stage, plan, 900)?.performanceTick).toBe(frameTick(900));
      expect([sha(a), sha(b)]).toEqual(original);
      expect(await repo.verifyAssets()).toEqual([]);
    } finally { repo?.close(); rmSync(root, { recursive: true, force: true }); }
  }, 120_000);
});
