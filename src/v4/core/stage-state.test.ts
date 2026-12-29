import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createProject, openProject, type ProjectAsset, type ProjectCommand, type ProjectRepository } from "./index";
import { sampleScene, sampleStageFrame, performanceTickForSource, type SceneStage, type StageBinding } from "../stage";
import { compileTimeline, mapVideoFrame, trimClip, reorderVideoClips, TICKS_PER_SECOND as SEC, type TimelineDocument, type RenderPlan } from "../timeline";

const durations = [8, 12, 4, 7, 6, 9, 6, 8]; // 60 seconds, eight shots
const sourceIn = SEC;
const scriptText = "阿宁从地标前走过，拿起钥匙。";
const frameRate = { num: 30, den: 1 };
const frameTick = SEC / frameRate.num;
const empty: TimelineDocument = { version: 1, frameRate, width: 320, height: 180, tracks: [] };

function world(): SceneStage {
  return {
    sceneId: "s", durationTick: 60 * SEC,
    cameras: [
      { id: "wide", name: "远景", fov: 50, keyframes: [
        { tick: 0, position: [0, 2, 7], target: [0, 1, 0] },
        { tick: 60 * SEC, position: [60, 2, 7], target: [60, 1, 0] },
      ] },
      { id: "close", name: "近景", fov: 35, keyframes: [
        { tick: 0, position: [1, 2, 2], target: [0, 1, 0] },
        { tick: 60 * SEC, position: [61, 2, 2], target: [60, 1, 0] },
      ] },
    ],
    objects: [
      { id: "actor-proxy", entityId: "actor", shape: "capsule", size: [.6, 1.8, .6], keyframes: [
        { tick: 0, position: [0, .9, 0], rotation: [0, 0, 0] },
        { tick: 60 * SEC, position: [60, .9, 0], rotation: [0, Math.PI, 0] },
      ] },
      { id: "key-proxy", entityId: "key", shape: "box", size: [.1, .05, .03], keyframes: [
        { tick: 0, position: [2, 1, 0], rotation: [0, 0, 0] },
        { tick: 14 * SEC, position: [2, 1, 0], rotation: [0, 0, 0] },
        { tick: 16 * SEC, position: [16, 1, 0], rotation: [0, 0, 0] },
        { tick: 60 * SEC, position: [60, 1, 0], rotation: [0, 0, 0] },
      ] },
    ],
    landmarks: [{ id: "station", name: "固定地标", position: [0, 0, 1], size: [2, 2, .5] }],
  };
}

describe("Phase 2 shared stage through real project commands", () => {
  let dir: string;
  let repo: ProjectRepository<TimelineDocument>;
  let serial: number;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aivora-stage-"));
    repo = createProject(dir, {
      title: "站台", scriptText, episodes: [{ id: "e", title: "一集" }], timeline: empty,
    });
    serial = 0;
  });
  afterEach(() => { repo.close(); rmSync(dir, { recursive: true, force: true }); });
  function run(command: ProjectCommand<TimelineDocument>) {
    return repo.execute({ operationId: `op-${++serial}`, expectedRevision: repo.snapshot().revision, command });
  }
  function reopen() { repo.close(); repo = openProject(dir); }
  function media(kind: "video" | "audio", identity: string, durationTick: number): ProjectAsset {
    // Real managed storage bytes for repository integrity; no claim that synthetic bytes decode.
    const bytes = Buffer.from(identity);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const asset: ProjectAsset = { id: sha256, sha256, name: identity, kind,
      relativePath: `media/${sha256}.${kind === "video" ? "mp4" : "wav"}`, byteLength: bytes.length, durationTick };
    mkdirSync(join(dir, "media"), { recursive: true });
    writeFileSync(join(dir, asset.relativePath), bytes);
    run({ type: "addAsset", asset });
    return asset;
  }
  function seed() {
    run({ type: "setFilmOutline", outline: {
      id: "outline", scriptRevision: repo.snapshot().film.scriptRevision,
      scenes: [{ id: "s", episodeId: "e", title: "站台", locationId: "station-asset" }],
      entities: [{ id: "actor", kind: "character", name: "阿宁" }, { id: "key", kind: "prop", name: "钥匙" },
        { id: "station-asset", kind: "location", name: "站台" }],
      beats: [{ id: "beat", sceneId: "s", kind: "action", text: scriptText, sourceStart: 0,
        sourceEnd: scriptText.length, characterIds: ["actor"], props: ["key"] }],
    } });
    const video = media("video", "video", 20 * SEC);
    const audio = media("audio", "voice", 10 * SEC);
    let start = 0;
    const bindings: StageBinding[] = [];
    const clips = durations.map((seconds, i) => {
      const shotId = `s-${i}`, clipId = `c-${i}`, durationTick = seconds * SEC;
      run({ type: "addShot", shot: { id: shotId, sceneId: "s", title: shotId } });
      const clip = { id: clipId, assetId: video.id, sourceInTick: sourceIn, sourceOutTick: sourceIn + durationTick, timelineStartTick: start };
      bindings.push({ clipId, assetId: video.id, shotId, sceneId: "s", cameraId: i % 2 ? "close" : "wide",
        sourceInTick: sourceIn, sourceOutTick: sourceIn + durationTick,
        performanceInTick: start, performanceOutTick: start + durationTick });
      start += durationTick;
      return clip;
    });
    const timeline: TimelineDocument = { ...empty, audioMode: "tracks", tracks: [
      { id: "v", kind: "video", clips },
      { id: "speech", kind: "audio", clips: [{ id: "voice1", assetId: audio.id, sourceInTick: 0, sourceOutTick: 10 * SEC, timelineStartTick: 0 }] },
    ] };
    run({ type: "replaceTimeline", timeline });
    const result = run({ type: "setSceneStage", stage: world(), bindings });
    return { result, bindings, video };
  }
  it("60s/1800 frames, all eight midpoints and all 14 sides of seven cuts use the same original performance axis", () => {
    const { result, bindings } = seed();
    const plan = compileTimeline(result.timeline);
    expect(plan.totalFrames).toBe(1800);
    for (let frame = 0; frame < plan.totalFrames; frame++) {
      const sample = sampleStageFrame(result.stage, plan, frame)!;
      expect(sample.performanceTick).toBe(frame * frameTick);
      expect(sample.sourceTick).toBe(mapVideoFrame(plan, frame)?.sourceTick);
      expect(sample.objects[0]?.position[0]).toBeCloseTo(frame / 30, 10);
      expect(sample.objects[0]?.entityId).toBe("actor");
      expect(sample.landmarks[0]?.id).toBe("station");
    }
    let seams = 0;
    for (const [i, span] of plan.videoSpans.entries()) {
      const mid = span.outputStartFrame + Math.floor(span.outputFrames / 2);
      const sample = sampleStageFrame(result.stage, plan, mid)!;
      expect(sample.shotId).toBe(bindings[i]!.shotId);
      expect(sample.camera.id).toBe(bindings[i]!.cameraId);
      if (i) {
        const left = sampleStageFrame(result.stage, plan, span.outputStartFrame - 1)!;
        const right = sampleStageFrame(result.stage, plan, span.outputStartFrame)!;
        expect(right.performanceTick - left.performanceTick).toBe(frameTick);
        expect(right.shotId).not.toBe(left.shotId);
        expect(right.camera.id).not.toBe(left.camera.id);
        seams++;
      }
    }
    expect(seams).toBe(7);
    expect(sampleStageFrame(result.stage, plan, 1800)).toBeNull();
    expect(sampleStageFrame(result.stage, plan, 450)?.objects[1]?.position[0]).toBeCloseTo(9); // moving prop middle
  });
  it("trim/ripple/reorder use source range, and SQLite undo/reopen preserves original binding and audio", () => {
    const { result } = seed();
    const trimmed = trimClip(result.timeline, "v", "c-0", 2 * SEC, 9 * SEC);
    const changed = run({ type: "replaceTimeline", timeline: trimmed });
    const plan = compileTimeline(changed.timeline);
    expect(plan.totalFrames).toBe(1770);
    expect(sampleStageFrame(changed.stage, plan, 0)?.performanceTick).toBe(SEC);
    expect(sampleStageFrame(changed.stage, plan, 210)?.shotId).toBe("s-1");
    expect(sampleStageFrame(changed.stage, plan, 210)?.performanceTick).toBe(8 * SEC);
    expect(changed.stage).toEqual(result.stage);
    expect(changed.timeline.tracks[1]).toEqual(result.timeline.tracks[1]);
    reopen();
    const restored = repo.undo(changed.revision, "undo-ripple");
    expect(restored.timeline).toEqual(result.timeline);
    expect(restored.stage).toEqual(result.stage);
    const swapped = reorderVideoClips(restored.timeline, "v", ["c-1", "c-0", ...Array.from({ length: 6 }, (_, i) => `c-${i+2}`)]);
    const reordered = run({ type: "replaceTimeline", timeline: swapped });
    expect(sampleStageFrame(reordered.stage, compileTimeline(swapped), 0)?.performanceTick).toBe(8 * SEC);
    expect(reordered.timeline.tracks[1]).toEqual(result.timeline.tracks[1]);
  });
  it("one stage-only geometry change and undo do not modify adopted media or voice timeline", () => {
    const { result } = seed();
    const stage = world();
    stage.objects[0]!.keyframes[1]!.position[0] = 120;
    const changed = run({ type: "setSceneStage", stage });
    expect(changed.timeline).toEqual(result.timeline);
    expect(changed.assets).toEqual(result.assets);
    expect(changed.film).toEqual(result.film);
    expect(changed.stage.bindings).toEqual(result.stage.bindings);
    expect(sampleStageFrame(changed.stage, compileTimeline(changed.timeline), 900)?.objects[0]?.position[0]).toBeCloseTo(60);
    reopen(); expect(repo.snapshot()).toEqual(changed);
    const undone = repo.undo(changed.revision, "undo-stage");
    expect(undone.stage).toEqual(result.stage);
    expect(undone.timeline).toEqual(result.timeline);
    expect(undone.assets).toEqual(result.assets);
    expect(undone.film).toEqual(result.film);
  });
  it("rejects invalid identities, keyframes, camera and out-of-range bindings atomically", () => {
    const { result, bindings } = seed();
    const invalid = world(); invalid.objects[0]!.entityId = "not-an-entity";
    expect(() => run({ type: "setSceneStage", stage: invalid })).toThrow("不能改绑");
    const badKeys = world(); badKeys.objects[0]!.keyframes.reverse();
    expect(() => run({ type: "setSceneStage", stage: badKeys })).toThrow("关键帧");
    const noCamera = world(); noCamera.cameras = [];
    expect(() => run({ type: "setSceneStage", stage: noCamera })).toThrow("摄影机");
    expect(() => run({ type: "setStageBinding", binding: { ...bindings[0]!, sourceOutTick: 99 * SEC } })).toThrow("素材范围");
    expect(() => run({ type: "setSceneStage", stage: world(), bindings: [{ ...bindings[0]!, shotId: "no-shot" }] })).toThrow("原镜头");
    expect(repo.snapshot()).toEqual(result);
  });
  it("split inheritance requires explicit stable shotId and source identity; mismatched new asset or ambiguous basis returns null", () => {
    const { result, bindings } = seed();
    const plan = compileTimeline(result.timeline);
    const first = plan.videoSpans[0]!;
    const split = { ...first, clipId: "split-2", shotId: "s-0", sourceInTick: 3 * SEC };
    // Future timeline edit branch supplies explicit shotId. Build a compiled span oracle without changing timeline ownership.
    const remap: RenderPlan = { ...plan, videoSpans: [split, ...plan.videoSpans.slice(1)] };
    expect(sampleStageFrame(result.stage, remap, 0)?.performanceTick).toBe(2 * SEC);
    expect(sampleStageFrame(result.stage, { ...plan, videoSpans: [{ ...split, assetId: "other" }, ...plan.videoSpans.slice(1)] }, 0)).toBeNull();
    expect(sampleStageFrame({ ...result.stage, bindings: [...bindings, { ...bindings[0]!, clipId: "other", cameraId: "close" }] }, remap, 0)).toBeNull();
    expect(performanceTickForSource(bindings[0]!, bindings[0]!.sourceOutTick)).toBeNull();
    expect(sampleScene(world(), 60 * SEC, "wide").objects[0]?.position[0]).toBe(60);
  });
});
