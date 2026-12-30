import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sampleStageFrame, type StageState } from "../stage";
import { compileTimeline, frameToTick, secondsToTicks, type TimelineDocument } from "../timeline";
import { exportStageGuide, projectStageRgb, stageGuideBasis } from "./index";

const tools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
const fps = { num: 24, den: 1 };
const t = (s: number) => secondsToTicks(s);
const ft = (f: number) => frameToTick(f, fps);
const doc: TimelineDocument = { version: 1, width: 160, height: 90, frameRate: fps, tracks: [{
  id: "v", kind: "video", clips: [
    { id: "a", shotId: "shot-a", assetId: "asset-a", timelineStartTick: 0, sourceInTick: t(2), sourceOutTick: t(10) },
    { id: "b", shotId: "shot-b", assetId: "asset-b", timelineStartTick: t(8), sourceInTick: t(5), sourceOutTick: t(17) },
  ],
}] };
const plan = compileTimeline(doc);
const state: StageState = { worlds: [{
  sceneId: "scene", durationTick: t(24),
  objects: [{ id: "actor-model", entityId: "actor", shape: "capsule", size: [0.6, 1.8, 0.6],
    keyframes: [
      { tick: 0, position: [-2, .9, 0], rotation: [0, 0, 0] },
      { tick: t(6), position: [0, .9, 0], rotation: [0, 1, 0] },
      { tick: t(10), position: [2, .9, 0], rotation: [0, 2, 0] },
      { tick: t(16), position: [0, .9, -2], rotation: [0, 3, 0] },
      { tick: t(22), position: [-2, .9, 0], rotation: [0, 4, 0] },
    ] },
  { id: "prop-model", entityId: "prop", shape: "box", size: [1, .4, .4],
    keyframes: [{ tick: 0, position: [1, .2, 1], rotation: [0, 0, 0] }] }],
  cameras: [
    { id: "cam-a", name: "A", fov: 50, keyframes: [{ tick: 0, position: [0, 3, 8], target: [0, .8, 0] }] },
    { id: "cam-b", name: "B", fov: 55, keyframes: [{ tick: 0, position: [7, 3, 6], target: [0, .8, 0] },
      { tick: t(22), position: [4, 3, 7], target: [0, .8, 0] }] },
  ],
  landmarks: [{ id: "door", name: "door", position: [-2, 1, -2], size: [1, 2, .2] }],
}], bindings: [
  { clipId: "a", shotId: "shot-a", assetId: "asset-a", sceneId: "scene", cameraId: "cam-a",
    sourceInTick: 0, sourceOutTick: t(10), performanceInTick: 0, performanceOutTick: t(10) },
  { clipId: "b", shotId: "shot-b", assetId: "asset-b", sceneId: "scene", cameraId: "cam-b",
    sourceInTick: t(5), sourceOutTick: t(17), performanceInTick: t(10), performanceOutTick: t(22) },
] };
const options = { width: 160, height: 90, revision: "test-revision" };
let root: string;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function decodedHash(file: string, frame: number): string {
  const result = spawnSync(tools.ffmpegPath, ["-v", "error", "-i", file, "-vf", `select=eq(n\\,${frame})`,
    "-frames:v", "1", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-threads", "1", "pipe:1"], { windowsHide: true });
  if (result.status !== 0) throw result.error ?? new Error(result.stderr.toString());
  expect(result.stdout.length).toBe(160 * 90 * 3 / 2);
  return sha(result.stdout);
}

describe("actual CFR stage proxy guide", () => {
  beforeAll(async () => { root = await mkdtemp(join(tmpdir(), "aivora-guide-test-")); });
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });
  it.each([
    { name: "8s", startFrame: 0, endFrame: 192, mid: 96, sourceMid: t(6), performanceMid: t(6), cameraId: "cam-a" },
    { name: "12s", startFrame: 192, endFrame: 480, mid: 144, sourceMid: t(11), performanceMid: t(16), cameraId: "cam-b" },
  ])("renders and independently decodes $name mid-action source and timing", async ({ name, startFrame, endFrame, mid, sourceMid, performanceMid, cameraId }) => {
    const range = { startFrame, endFrame }, output = join(root, name);
    const manifest = await exportStageGuide(state, plan, range, output, tools, options);
    expect(manifest.frameCount).toBe(endFrame - startFrame);
    expect(manifest.durationTick).toBe(ft(endFrame - startFrame));
    expect(manifest.frames.at(-1)?.ptsTick).toBe(ft(endFrame - startFrame - 1));
    expect(manifest.basisSha256).toBe(stageGuideBasis(state, plan, range, options));
    expect(manifest.providerVerified).toBe(false);
    const middle = manifest.frames[mid]!;
    expect(middle).toMatchObject({ frame: startFrame + mid, sourceTick: sourceMid, performanceTick: performanceMid, cameraId });
    const sample = sampleStageFrame(state, plan, startFrame + mid)!;
    expect(sample.objects[0]?.position).toEqual(name === "8s" ? [0, .9, 0] : [0, .9, -2]);
    expect(middle.rgbSha256).toBe(sha(projectStageRgb(sample, 160, 90)));
    expect(middle.decodedSha256).not.toBe(manifest.frames[0]?.decodedSha256);
    expect(middle.decodedSha256).not.toBe(manifest.frames.at(-1)?.decodedSha256);
    for (const i of [0, mid, manifest.frameCount - 1]) {
      expect(manifest.frames[i]?.decodedSha256).toBe(decodedHash(join(output, "control.mp4"), i));
    }
    for (const file of Object.values(manifest.files)) {
      const bytes = await readFile(join(output, file.name));
      expect(file.sha256).toBe(sha(bytes));
      expect(file.byteLength).toBe(bytes.length);
    }
    expect(JSON.parse(await readFile(join(output, "manifest.json"), "utf8"))).toEqual(manifest);
    await expect(exportStageGuide(state, plan, range, output, tools, options)).rejects.toThrow(/存在/);
    expect(JSON.parse(await readFile(join(output, "manifest.json"), "utf8"))).toEqual(manifest);
  }, 30000);
  it("renders an explicit generation-only tail hold at the exact eight-second edit boundary",async()=>{
    const range={startFrame:0,endFrame:192},output=join(root,"generation-handle");
    const withHold={...options,tailHoldFrames:1};
    const manifest=await exportStageGuide(state,plan,range,output,tools,withHold);
    expect(manifest.range).toEqual(range);expect(manifest.frameCount).toBe(193);expect(manifest.durationTick).toBe(ft(193));
    expect(manifest.frames[191]).toMatchObject({frame:191,shotId:"shot-a",ptsTick:ft(191)});
    expect(manifest.frames[192]).toMatchObject({frame:191,shotId:"shot-a",ptsTick:ft(192),tailHold:true,
      rgbSha256:manifest.frames[191]!.rgbSha256,sampleSha256:manifest.frames[191]!.sampleSha256});
    expect(manifest.frames.slice(0,192).every(f=>!f.tailHold&&f.shotId==="shot-a")).toBe(true);
    expect(manifest.frames[192]?.decodedSha256).toBe(decodedHash(join(output,"control.mp4"),192));
    expect(manifest.basisSha256).toBe(stageGuideBasis(state,plan,range,withHold));
    expect(manifest.basisSha256).not.toBe(stageGuideBasis(state,plan,range,options));
  },30000);
  it("decodes a selected continuous range crossing the cut without resetting source mapping", async () => {
    const range = { startFrame: 190, endFrame: 195 };
    const output = join(root, "seam");
    const manifest = await exportStageGuide(state, plan, range, output, tools, options);
    expect(manifest.frames.map((frame) => [frame.clipId, frame.sourceTick, frame.ptsTick])).toEqual([
      ["a", t(2) + ft(190), 0], ["a", t(2) + ft(191), ft(1)],
      ["b", t(5), ft(2)], ["b", t(5) + ft(1), ft(3)], ["b", t(5) + ft(2), ft(4)],
    ]);
    expect(decodedHash(join(output, "control.mp4"), 2)).toBe(manifest.frames[2]?.decodedSha256);
  }, 30000);
  it("rejects cancelled, stale/unbound or wrong-aspect requests and publishes nothing", async () => {
    const range = { startFrame: 190, endFrame: 195 };
    const controller = new AbortController(); controller.abort();
    const cancelled = join(root, "cancelled");
    await expect(exportStageGuide(state, plan, range, cancelled, tools, options, controller.signal)).rejects.toThrow(/取消/);
    await expect(stat(cancelled)).rejects.toThrow();
    const runningController = new AbortController();
    const during = join(root, "during");
    const job = exportStageGuide(state, plan, { startFrame: 0, endFrame: 480 }, during, tools, options, runningController.signal);
    const timeout = setTimeout(() => runningController.abort(), 15);
    try { await expect(job).rejects.toThrow(/取消/); } finally { clearTimeout(timeout); }
    await expect(stat(during)).rejects.toThrow();
    const unbound = join(root, "unbound");
    const broken = { ...state, bindings: state.bindings.slice(0, 1) };
    await expect(exportStageGuide(broken, plan, range, unbound, tools, options)).rejects.toThrow(/关联/);
    await expect(stat(unbound)).rejects.toThrow();
    await expect(exportStageGuide(state, plan, range, join(root, "aspect"), tools, { ...options, width: 162 })).rejects.toThrow(/画幅/);
    expect(stageGuideBasis(state, plan, range, options)).not.toBe(stageGuideBasis(state, plan, range, { ...options, revision: "next" }));
    expect(stageGuideBasis(state, plan, range, options)).not.toBe(stageGuideBasis(broken, plan, range, options));
    expect((await readdir(root)).some((name) => name.startsWith(".aivora-stage-guide-"))).toBe(false);
  }, 30000);
});
