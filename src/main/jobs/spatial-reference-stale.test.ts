import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { autoInferShotBlocking, computeSpatialBlockingDigest } from "../../shared/spatial-auto-blocking";
import { OAuthManager } from "../auth/auth-manager";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";
import { ProviderRateLimiter } from "./provider-rate-limiter";
import { rememberWorkerCapabilities } from "../providers/worker-capabilities";
import { SpatialActorTrackSchema } from "../../shared/types/spatial-stage";
import { GEMINI_OFFICIAL_BASE_URL, GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";
import { spatialBakeContextDigest } from "./spatial-bake-context";

it("distinguishes a written spatial direction from image or MP4 inputs to Omni", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-input-manifest-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  const config = new GlobalConfigStore(path.join(root, "config"), {
    isAvailable: () => true, encryptToBase64: () => "mock", decryptFromBase64: () => "test-only",
  });
  try {
    const ws = projects.createProject({ name: "纸笺动作", aspectRatio: "9:16" });
    const shot = ws.shots[0]!;
    const target = { projectId: ws.project.id, shotId: shot.id };
    const provider = config.saveProvider({ name: "video", protocol: "gemini-official", purpose: "video-only",
      baseUrl: GEMINI_OFFICIAL_BASE_URL, apiKey: "test-only", models: [GEMINI_OMNI_VIDEO_MODEL], enabled: true });
    config.updateRouting({ video: { source: "provider", sourceId: provider.id, modelId: GEMINI_OMNI_VIDEO_MODEL },
      image: null, tts: null, script: null });
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined),
      async () => { throw new Error("no network in plan preparation"); });
    projects.updateShot({ ...target, durationSec: 4, visualPrompt: "沿书架方向翻页，夹起纸笺。" });
    const makePlan = () => queue.preparePlan({ ...target, kind: "video", qualityTier: "draft" });
    const baseline = makePlan();
    expect(baseline.canRun, baseline.blockingReason ?? "").toBe(true);
    expect(baseline.visualInputs?.spatial).toBeUndefined();
    const spatialBlocking = { ...autoInferShotBlocking({ workspace: ws, shot }),
      actors: [SpatialActorTrackSchema.parse({ assetId: "actor", label: "取信人", startPos: [0,0,0], endPos: [0,0,0] })] };
    projects.updateShot({ ...target, spatialBlocking });
    const plan = makePlan();
    expect(plan.canRun, plan.blockingReason ?? "").toBe(true);
    expect(plan.visualInputs).toEqual({ images: [], video: false, spatial: { text: true, image: false, motion: false } });
    expect(plan.lockedInput.finalPrompt).toContain("取信人");
    expect(plan.lockedInput.finalPrompt).not.toBe(baseline.lockedInput.finalPrompt);
    expect(plan.lockedInput.referenceVideoMediaPath).toBeNull();
  } finally {
    projects.closeAll();
    config.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("blocks stale spatial guide before planning and after an approved plan waits for dispatch", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-stale-spatial-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  const config = new GlobalConfigStore(path.join(root, "config"), { isAvailable: () => true, encryptToBase64: (s) => Buffer.from(s).toString("base64"), decryptFromBase64: (s) => Buffer.from(s, "base64").toString() });
  const held: Array<() => void> = [];
  try {
    const ws = projects.createProject({ name: "空间测试", aspectRatio: "16:9" });
    const shot = ws.shots[0]!;
    mkdirSync(path.join(ws.dirPath, "assets"), { recursive: true });
    writeFileSync(path.join(ws.dirPath, "assets", "guide.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=", "base64"));
    const base = { ...autoInferShotBlocking({ workspace: ws, shot }), renderPass: "backdrop_composite" as const, bakedFirstFramePath: "assets/guide.png", bakedRefVideoPath: null, bakedLastFramePath: null };
    const fresh = { ...base, bakedDigest: computeSpatialBlockingDigest(base), bakedContextDigest: spatialBakeContextDigest(ws, shot, base) };
    projects.updateShot({ projectId: ws.project.id, shotId: shot.id, spatialBlocking: fresh });
    const provider = config.saveProvider({ name: "mock", protocol: "openai-image", baseUrl: "https://example.test", apiKey: "key", models: ["gpt-image-1"], enabled: true });
    config.updateRouting({ image: { source: "provider", sourceId: provider.id, modelId: "gpt-image-1" }, video: null, tts: null, script: null });
    const limiter = new ProviderRateLimiter();
    let posts = 0;
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined), async () => { posts++; return Response.json({ data: [] }); }, 1, 2, limiter);
    const plan = queue.preparePlan({ projectId: ws.project.id, shotId: shot.id, kind: "image" });
    expect(plan.canRun, plan.blockingReason ?? "").toBe(true);
    expect(plan.visualInputs?.spatial).toMatchObject({ image: true, motion: false });
    expect(plan.visualInputs?.images.map((item) => item.mediaPath)).toContain("assets/guide.png");
    for (let i = 0; i < 4; i++) held.push(await limiter.acquire(`openai-image:${provider.id}`, 4));
    const pending = queue.confirmAndRun(plan);
    const changed = { ...fresh, cameraStart: { ...fresh.cameraStart, fovDeg: fresh.cameraStart.fovDeg + 1 } };
    projects.updateShot({ projectId: ws.project.id, shotId: shot.id, spatialBlocking: changed });
    held.pop()?.();
    expect((await pending).ok).toBe(false);
    expect(posts).toBe(0);
    const stalePlan = queue.preparePlan({ projectId: ws.project.id, shotId: shot.id, kind: "image" });
    expect(stalePlan.canRun).toBe(false);
    expect(stalePlan.blockingReason).toMatch(/空间|烘焙/);
  } finally { held.forEach((release) => release()); projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); }
});

it("rejects an obsolete selected baked first frame or reference video even with a declared capable Worker", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-stale-spatial-video-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  const config = new GlobalConfigStore(path.join(root, "config"), { isAvailable: () => true, encryptToBase64: (s) => Buffer.from(s).toString("base64"), decryptFromBase64: (s) => Buffer.from(s, "base64").toString() });
  try {
    const ws = projects.createProject({ name: "空间视频", aspectRatio: "16:9" });
    const shot = ws.shots[0]!;
    const png = path.join(root, "frame.png");
    writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=", "base64"));
    projects.importShotTakeFromPath({ projectId: ws.project.id, shotId: shot.id, kind: "image", sourceFilePath: png, providerInfoLabel: "[3D预演垫图] 空间走位合成帧" });
    copyFileSync(png, path.join(ws.dirPath, "assets", "guide.png"));
    writeFileSync(path.join(ws.dirPath, "assets", "guide.mp4"), "fixture-video");
    const blocking = { ...autoInferShotBlocking({ workspace: ws, shot }), bakedRefVideoPath: "assets/guide.mp4", bakedFirstFramePath: "assets/guide.png", bakedLastFramePath: null };
    const fresh = { ...blocking, bakedDigest: computeSpatialBlockingDigest(blocking), bakedContextDigest: spatialBakeContextDigest(ws, shot, blocking) };
    projects.updateShot({ projectId: ws.project.id, shotId: shot.id, spatialBlocking: fresh, videoGenMode: "multimodal_ref", referenceVideoPath: "assets/guide.mp4" });
    const selectedTakeId = projects.openProject(ws.project.id).shots.find((item) => item.id === shot.id)!.selectedImageTakeId!;
    expect(() => projects.selectTake({ projectId: ws.project.id, shotId: shot.id, takeId: selectedTakeId, kind: "image" })).not.toThrow();
    const provider = config.saveProvider({ name: "worker", protocol: "comfy-worker", baseUrl: "https://spatial-worker.test", apiKey: "key", models: ["wan2.2-i2v-5b"], enabled: true });
    config.updateRouting({ image: null, video: { source: "provider", sourceId: provider.id, modelId: "wan2.2-i2v-5b" }, tts: null, script: null });
    rememberWorkerCapabilities("https://spatial-worker.test", "key", { version: "aivora-worker-capabilities-v1", models: [{ id: "wan2.2-i2v-5b", video_inputs: ["image_base64", "reference_images", "reference_video_base64"] }] });
    let posts = 0;
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined), async () => { posts++; throw new Error("unexpected POST"); });
    const plan = queue.preparePlan({ projectId: ws.project.id, shotId: shot.id, kind: "video" });
    expect(plan.canRun, plan.blockingReason ?? "").toBe(true);
    expect(plan.visualInputs?.spatial?.motion).toBe(true);
    expect(plan.visualInputs?.video).toBe(true);
    const changed = { ...fresh, cameraStart: { ...fresh.cameraStart, fovDeg: fresh.cameraStart.fovDeg + 1 } };
    projects.updateShot({ projectId: ws.project.id, shotId: shot.id, spatialBlocking: changed });
    expect(() => projects.selectTake({ projectId: ws.project.id, shotId: shot.id, takeId: selectedTakeId, kind: "image" })).toThrow(/重新烘焙/);
    await expect(queue.confirmAndRun(plan)).rejects.toThrow(/空间机位烘焙参考已过期/);
    const stale = queue.preparePlan({ projectId: ws.project.id, shotId: shot.id, kind: "video" });
    expect(stale.canRun).toBe(false);
    expect(stale.blockingReason).toMatch(/空间|烘焙/);
    expect(posts).toBe(0);
  } finally { rememberWorkerCapabilities("https://spatial-worker.test", "key", null); projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); }
});
