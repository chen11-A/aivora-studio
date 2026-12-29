import { rememberWorkerCapabilities } from "../providers/worker-capabilities";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { BatchJobScheduler } from "./batch-scheduler";
import { GenerationJobQueue } from "./job-queue";
import { ProviderRateLimiter } from "./provider-rate-limiter";
import { detectGenerationPlanDrift, PlanDriftError } from "./plan-drift";
import * as imageBytes from "./reference-image-bytes";

const tempDirs: string[] = [];
const openProjectStores: ProjectStore[] = [];
const openGlobalStores: GlobalConfigStore[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

const PNG_FIRST_FRAME_A = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_FIRST_FRAME_B = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const workerScopes: Array<() => void> = [];
function confirmWorker(config: GlobalConfigStore, provider: { id: string; models: string[] }) {
  const catalog = config.getProviderCredentials(provider.id, "catalog")!;
  const { baseUrl } = catalog.view;
  const verified = rememberWorkerCapabilities(baseUrl, catalog.apiKey, {
    version: "aivora-worker-capabilities-v1",
    models: provider.models.map(id => ({ id, video_inputs: ["image_base64"] })),
  }, provider.models);
  workerScopes.push(() => { rememberWorkerCapabilities(baseUrl, catalog.apiKey, null); });
  expect(verified).toEqual(provider.models);
  expect(config.saveProviderModelsIfUnchanged(catalog, verified)).toBe(true);
}

function trackStores(base: string) {
  const projects = new ProjectStore(path.join(base, "ws"));
  const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
  openProjectStores.push(projects);
  openGlobalStores.push(globalConfig);
  return { projects, globalConfig };
}

afterEach(() => {
  for (const clear of workerScopes.splice(0)) clear();
  while (openProjectStores.length > 0) {
    try {
      openProjectStores.pop()!.closeAll();
    } catch {
      // ignore double-close
    }
  }
  while (openGlobalStores.length > 0) {
    try {
      openGlobalStores.pop()!.close();
    } catch {
      // ignore double-close
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("GenerationPlan drift pause & locked snapshot consistency (v1.9.3 regression)", () => {
  it("does not POST if the approved image changes between byte snapshot and conversion", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-snapshot-convert-race-")); tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const provider = globalConfig.saveProvider({ name: "worker", protocol: "comfy-worker", baseUrl: "https://frame.test", models: ["wan2.2-i2v-5b"], apiKey: "key", enabled: true });
    confirmWorker(globalConfig, provider);
    globalConfig.updateRouting({ script: null, image: null, video: { source: "provider", sourceId: provider.id, modelId: "wan2.2-i2v-5b" }, tts: null });
    const ws = projects.createProject({ name: "转换竞争", aspectRatio: "16:9" }), shotId = ws.shots[0]!.id, source = path.join(base, "source.png");
    writeFileSync(source, PNG_FIRST_FRAME_A); projects.importShotTakeFromPath({ projectId: ws.project.id, shotId, kind: "image", sourceFilePath: source });
    let posts = 0;
    const queue = new GenerationJobQueue(projects, globalConfig, new OAuthManager(globalConfig, async () => undefined), async () => { posts++; return Response.json({}); }, 1, 2);
    const plan = queue.preparePlan({ projectId: ws.project.id, shotId, kind: "video" }); expect(plan.canRun).toBe(true);
    const image = path.join(ws.dirPath, plan.lockedInput.referenceMediaPath!);
    const spy = vi.spyOn(imageBytes, "prepareReferenceImageBytes").mockImplementationOnce(async (bytes) => { expect(bytes).toEqual(PNG_FIRST_FRAME_A); writeFileSync(image, PNG_FIRST_FRAME_B); return { base64: bytes.toString("base64"), mime: "image/png", compressed: false }; });
    try { const result = await queue.confirmAndRun(plan); expect(result.ok).toBe(false); expect(posts).toBe(0); expect(spy).toHaveBeenCalledOnce(); }
    finally { spy.mockRestore(); }
  });
  it("never sends an approved first-frame after identical content is rejected", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-rejected-ref-")); tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const provider = globalConfig.saveProvider({ name: "worker", protocol: "comfy-worker", baseUrl: "https://frame.test", models: ["wan2.2-i2v-5b"], apiKey: "key", enabled: true });
    confirmWorker(globalConfig, provider);
    globalConfig.updateRouting({ script: null, image: null, video: { source: "provider", sourceId: provider.id, modelId: "wan2.2-i2v-5b" }, tts: null });
    const ws = projects.createProject({ name: "拒绝参考", aspectRatio: "16:9" }), shotId = ws.shots[0]!.id, source = path.join(base, "frame.png");
    writeFileSync(source, PNG_FIRST_FRAME_A);
    projects.importShotTakeFromPath({ projectId: ws.project.id, shotId, kind: "image", sourceFilePath: source });
    const selectedWorkspace = projects.openProject(ws.project.id), selected = selectedWorkspace.shots.find((shot) => shot.id === shotId)!.selectedImageTakeId;
    const selectedSha = selectedWorkspace.takes.find((take) => take.id === selected)!.mediaSha256;
    const duplicate = projects.importShotTakeFromPath({ projectId: ws.project.id, shotId, kind: "image", sourceFilePath: source, preserveExistingSelection: true }).takes.find((take) => take.shotId === shotId && take.kind === "image" && take.id !== selected && take.mediaSha256 === selectedSha)!;
    const limiter = new ProviderRateLimiter(), releases = await Promise.all(Array.from({ length: 2 }, () => limiter.acquire(`comfy-worker:${provider.id}`, 2, undefined, { capability: "video", globalLimit: 4 })));
    let posts = 0;
    const queue = new GenerationJobQueue(projects, globalConfig, new OAuthManager(globalConfig, async () => undefined), async (_url, init) => { if (init?.method === "POST") posts++; return Response.json({}); }, 1, 2, limiter);
    const plan = queue.preparePlan({ projectId: ws.project.id, shotId, kind: "video" }); expect(plan.canRun).toBe(true);
    expect(plan.lockedInput.firstFrameMediaSha256).toBe(duplicate.mediaSha256);
    const preview = queue.preparePlan({ projectId: ws.project.id, shotId, kind: "video" });
    expect(preview.planId).not.toBe(plan.planId);
    expect(preview.canRun).toBe(true);
    expect(queue.detectPlanDrift(preview)).toEqual({ drifted: false, reasons: [] });
    const pending = queue.confirmAndRun(plan);
    projects.withProjectDb(ws.project.id, (db) => db.run("UPDATE takes SET rejected = 1 WHERE id = ?", duplicate.id));
    expect(projects.openProject(ws.project.id).takes.find((take) => take.id === duplicate.id)?.rejected).toBe(true);
    expect(detectGenerationPlanDrift(projects.openProject(ws.project.id), plan).reasons).toContain("参考素材已被拒绝");
    expect(queue.detectPlanDrift(preview).reasons).toContain("参考素材已被拒绝");
    releases.forEach((release) => release());
    const result = await pending; expect(result.ok).toBe(false); expect(posts).toBe(0);
    expect(queue.preparePlan({ projectId: ws.project.id, shotId, kind: "video" }).blockingReason).toContain("已拒绝");
  });
  it("does not post if the approved first-frame bytes change at the same path while queued", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-frame-bytes-"));
    tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const provider = globalConfig.saveProvider({ name: "worker", protocol: "comfy-worker", baseUrl: "https://frame.test", models: ["wan2.2-i2v-5b"], apiKey: "key", enabled: true });
    confirmWorker(globalConfig, provider);
    globalConfig.updateRouting({ script: null, image: null, video: { source: "provider", sourceId: provider.id, modelId: "wan2.2-i2v-5b" }, tts: null });
    const ws = projects.createProject({ name: "首帧校验", aspectRatio: "16:9" });
    const shotId = ws.shots[0]!.id;
    const source = path.join(base, "source.png");
    writeFileSync(source, PNG_FIRST_FRAME_A);
    projects.importShotTakeFromPath({ projectId: ws.project.id, shotId, kind: "image", sourceFilePath: source });
    const limiter = new ProviderRateLimiter();
    const releases = await Promise.all(Array.from({ length: 2 }, () => limiter.acquire(`comfy-worker:${provider.id}`, 2)));
    let posts = 0;
    const queue = new GenerationJobQueue(projects, globalConfig, new OAuthManager(globalConfig, async () => undefined), async () => { posts++; return Response.json({}); }, 1, 2, limiter);
    const plan = queue.preparePlan({ projectId: ws.project.id, shotId, kind: "video" });
    expect(plan.canRun).toBe(true);
    const pending = queue.confirmAndRun(plan);
    writeFileSync(path.join(ws.dirPath, plan.lockedInput.firstFrameMediaPath!), PNG_FIRST_FRAME_B);
    releases.forEach((release) => release());
    expect((await pending).ok).toBe(false);
    expect(posts).toBe(0);
  });
  it("never sends an approved plan that changes while waiting for a provider slot", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-slot-drift-"));
    tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const oauth = new OAuthManager(globalConfig, async () => undefined);
    const provider = globalConfig.saveProvider({ name: "test", protocol: "openai-image", baseUrl: "https://example.test/v1", models: ["test-image"], apiKey: "key", enabled: true });
    expect(globalConfig.saveProviderModelsIfUnchanged(globalConfig.getProviderCredentials(provider.id, "catalog")!, provider.models)).toBe(true);
    globalConfig.updateRouting({ script: null, image: { source: "provider", sourceId: provider.id, modelId: "test-image" }, video: null, tts: null });
    const ws = projects.openDemoProject();
    const shot = ws.shots[0]!;
    const limiter = new ProviderRateLimiter();
    const releases = await Promise.all(Array.from({ length: 4 }, () => limiter.acquire(`openai-image:${provider.id}`, 4)));
    let posts = 0;
    const fetcher: typeof fetch = async () => { posts++; return Response.json({ data: [] }); };
    const queue = new GenerationJobQueue(projects, globalConfig, oauth, fetcher, 1, 2, limiter);
    const plan = queue.preparePlan({ projectId: ws.project.id, shotId: shot.id, kind: "image" });
    expect(plan.canRun).toBe(true);
    const result = queue.confirmAndRun(plan);
    projects.updateShot({ projectId: ws.project.id, shotId: shot.id, visualPrompt: `${shot.visualPrompt} changed` });
    releases.forEach((release) => release());
    expect((await result).ok).toBe(false);
    expect(posts).toBe(0);
  });
  it("pauses ONLY the edited queued shot with clear reasons and lets unaffected batch shots finish normally", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-driftbatch-"));
    tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    const worker = globalConfig.saveProvider({
      name: "Colab L4",
      protocol: "comfy-worker",
      baseUrl: "https://drift-test.trycloudflare.com",
      models: ["wan2.2-i2v-5b"],
      apiKey: "tok_drift_secret",
      enabled: true,
    });
    confirmWorker(globalConfig, worker);
    globalConfig.updateRouting({
      script: null,
      image: null,
      video: { source: "provider", sourceId: worker.id, modelId: "wan2.2-i2v-5b" },
      tts: null,
    });

    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const sampleMp4 = path.join(base, "out.mp4");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x112233:s=320x180:r=24:d=1",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", sampleMp4,
    ]);
    const validMp4Bytes = readFileSync(sampleMp4);

    const pngAPath = path.join(base, "frame-a.png");
    const pngBPath = path.join(base, "frame-b.png");
    writeFileSync(pngAPath, PNG_FIRST_FRAME_A);
    writeFileSync(pngBPath, PNG_FIRST_FRAME_B);

    const demo = projects.openDemoProject();
    const epId = demo.episodes[0]!.id;
    const epSceneId = demo.scenes.find((sc) => sc.episodeId === epId)!.id;
    // Ensure at least 4 shots in episode so Shot 3 can pause while Shot 4 still completes!
    while (projects.openProject(demo.project.id).shots.filter((s) => s.episodeId === epId).length < 4) {
      projects.createShot({ projectId: demo.project.id, episodeId: epId, sceneId: epSceneId });
    }
    const epShots = projects
      .openProject(demo.project.id)
      .shots.filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(epShots.length).toBeGreaterThanOrEqual(4);

    const editedShot = epShots[2]!;
    const unaffectedShot4 = epShots[3]!;
    for (const s of epShots.slice(0, 4)) {
      projects.updateShot({ projectId: demo.project.id, shotId: s.id, videoPlanMode: "paid_video" });
    }
    projects.updateShot({
      projectId: demo.project.id,
      shotId: editedShot.id,
      visualPrompt: "确认版雨夜镜头提示词",
      negativePrompt: "确认版反向词",
      durationSec: 4,
    });
    projects.importShotTakeFromPath({
      projectId: demo.project.id,
      shotId: editedShot.id,
      kind: "image",
      sourceFilePath: pngAPath,
    });
    projects.updateShot({
      projectId: demo.project.id,
      shotId: unaffectedShot4.id,
      visualPrompt: "第四镜保持不变",
      durationSec: 5,
    });

    let releaseFirstTwo!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirstTwo = resolve;
    });
    let startedCount = 0;
    let firstTwoStarted!: () => void;
    const twoInFlight = new Promise<void>((resolve) => {
      firstTwoStarted = resolve;
    });

    const submittedPrompts: string[] = [];
    let taskSeq = 0;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.includes("/aivora/videos/submit")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
        submittedPrompts.push(body.prompt ?? "");
        const mySeq = ++taskSeq;
        if (mySeq <= 2) {
          startedCount += 1;
          if (startedCount === 2) firstTwoStarted();
          await gate;
        }
        return new Response(JSON.stringify({ task_id: `task_${mySeq}` }), { status: 200 });
      }
      if (method === "GET" && url.includes("/aivora/videos/status/")) {
        const taskId = url.split("/").pop();
        return new Response(
          JSON.stringify({
            status: "succeeded",
            progress: 100,
            download_url: `https://drift-test.trycloudflare.com/aivora/videos/file/${taskId}`,
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.includes("/aivora/videos/file/")) {
        return new Response(validMp4Bytes, { status: 200, headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("unexpected", { status: 500 });
    };

    const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 1, 5);
    const scheduler = new BatchJobScheduler(projects, queue);

    const overview = scheduler.prepareBatchPlan({
      projectId: demo.project.id,
      episodeId: epId,
      mode: "video",
    });
    expect(overview.canRun).toBe(false);
    expect(() => scheduler.startBatchRun(overview)).toThrow();
    const batchPlan = scheduler.prepareBatchPlan({
      projectId: overview.projectId, episodeId: overview.episodeId, mode: overview.mode,
      shotIds: overview.plans.map(p => p.shotId),
    });
    expect(batchPlan.canRun).toBe(true);
    expect(batchPlan.plans.length).toBe(4);

    scheduler.startBatchRun(batchPlan);
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([twoInFlight, new Promise<never>((_, reject) => {
        waitTimer = setTimeout(() => reject(new Error(`等待两个任务派发超时：${JSON.stringify(scheduler.getProgress(demo.project.id))}`)), 15_000);
      })]);
    } catch (error) {
      releaseFirstTwo();
      throw error;
    } finally { if (waitTimer) clearTimeout(waitTimer); }

    // Shots 3 & 4 are strictly queued while Shots 1 & 2 occupy concurrency=2 slots
    const midSnap = scheduler.getProgress(demo.project.id);
    expect(midSnap?.items[2]?.status).toBe("queued");
    expect(midSnap?.items[3]?.status).toBe("queued");

    // Mutate ONLY Shot 3 while queued (first frame, prompt, negativePrompt, durationSec)
    projects.updateShot({
      projectId: demo.project.id,
      shotId: editedShot.id,
      visualPrompt: "排队期间改写的新提示词",
      negativePrompt: "排队期间改写的新反向词",
      durationSec: 9,
    });
    projects.importShotTakeFromPath({
      projectId: demo.project.id,
      shotId: editedShot.id,
      kind: "image",
      sourceFilePath: pngBPath,
    });

    releaseFirstTwo();
    for (let i = 0; i < 200; i++) {
      const snap = scheduler.getProgress(demo.project.id);
      if (snap && !snap.running) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const finalSnap = scheduler.getProgress(demo.project.id);
    expect(finalSnap?.running).toBe(false);
    expect(finalSnap?.completedCount).toBe(3);
    expect(finalSnap?.pausedCount).toBe(1);
    expect(finalSnap?.failedCount).toBe(0);

    // ONLY Shot 3 paused with clear reason; Shot 4 still succeeded uninterrupted!
    expect(finalSnap?.items[0]?.status).toBe("succeeded");
    expect(finalSnap?.items[1]?.status).toBe("succeeded");
    expect(finalSnap?.items[2]?.status).toBe("paused");
    expect(finalSnap?.items[2]?.message).toContain("首帧图");
    expect(finalSnap?.items[2]?.message).toContain("提示词");
    expect(finalSnap?.items[2]?.message).toContain("反向提示词");
    expect(finalSnap?.items[2]?.message).toContain("时长");
    expect(finalSnap?.items[2]?.message).toContain("未扣费");
    expect(finalSnap?.items[3]?.status).toBe("succeeded");

    // Upstream received ONLY 3 submissions (Shot 3 sent ZERO requests!)
    expect(submittedPrompts).toHaveLength(3);
    expect(submittedPrompts.some((p) => p.includes("确认版雨夜镜头提示词"))).toBe(false);
    expect(submittedPrompts.some((p) => p.includes("排队期间改写的新提示词"))).toBe(false);
    expect(submittedPrompts.some((p) => p.includes("第四镜保持不变"))).toBe(true);
  });

  it("blocks single-shot TTS on dialogue/voice drift and blocks video dispatch if locked first-frame file was deleted", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-driftsingle-"));
    tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    const openai = globalConfig.saveProvider({
      name: "OpenAI 兼容",
      protocol: "openai-tts",
      baseUrl: "https://api.drift-tts.test/v1",
      models: ["tts-1"],
      apiKey: "sk_tts_drift",
      enabled: true,
    });
    expect(globalConfig.saveProviderModelsIfUnchanged(globalConfig.getProviderCredentials(openai.id, "catalog")!, openai.models)).toBe(true);
    const worker = globalConfig.saveProvider({
      name: "Colab L4",
      protocol: "comfy-worker",
      baseUrl: "https://drift-missing.trycloudflare.com",
      models: ["wan2.2-i2v-5b"],
      apiKey: "tok_missing_secret",
      enabled: true,
    });
    confirmWorker(globalConfig, worker);
    globalConfig.updateRouting({
      script: null,
      image: null,
      video: { source: "provider", sourceId: worker.id, modelId: "wan2.2-i2v-5b" },
      tts: { source: "provider", sourceId: openai.id, modelId: "tts-1" },
    });

    const demo = projects.openDemoProject();
    const charAsset = demo.assets.find((a) => a.kind === "character")!;
    projects.updateAsset({ projectId: demo.project.id, assetId: charAsset.id, voiceId: "nova" });
    const shot = demo.shots[0]!;
    projects.updateShot({
      projectId: demo.project.id,
      shotId: shot.id,
      speaker: charAsset.name,
      speakerAssetId: charAsset.id,
      speakerStatus: "confirmed",
      dialogue: "确认前的原始台词",
    });

    const ttsBodies: Array<{ input?: string; voice?: string }> = [];
    let videoCalls = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/audio/speech")) {
        ttsBodies.push(JSON.parse(String(init?.body ?? "{}")) as { input?: string; voice?: string });
        return new Response(Buffer.alloc(512, 0x41), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      }
      videoCalls += 1;
      return new Response("should not be called", { status: 500 });
    };

    const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 1, 2);

    // 1. Speech plan confirmed, then dialogue + voice edited before dispatch -> PlanDriftError & 0 calls
    const staleSpeechPlan = queue.preparePlan({ projectId: demo.project.id, shotId: shot.id, kind: "speech" });
    expect(staleSpeechPlan.canRun).toBe(true);

    projects.updateAsset({ projectId: demo.project.id, assetId: charAsset.id, voiceId: "onyx" });
    projects.updateShot({ projectId: demo.project.id, shotId: shot.id, dialogue: "确认后改掉的新台词" });

    const staleSpeechPlanResult = queue.confirmAndRun(staleSpeechPlan);
    await expect(staleSpeechPlanResult).rejects.toThrow(PlanDriftError);
    await expect(staleSpeechPlanResult).rejects.toThrow(/台词.*音色/);
    await expect(queue.confirmAndRun(staleSpeechPlan)).rejects.toThrow(/重新预览并确认/);
    expect(ttsBodies).toHaveLength(0);
    expect(queue.listJobs(demo.project.id)).toHaveLength(0);

    // 2. Re-confirmed speech plan without drift succeeds with exact locked voice & text
    const freshSpeechPlan = queue.preparePlan({ projectId: demo.project.id, shotId: shot.id, kind: "speech" });
    const okRes = await queue.confirmAndRun(freshSpeechPlan);
    expect(okRes.ok).toBe(true);
    expect(ttsBodies).toHaveLength(1);
    expect(ttsBodies[0]).toMatchObject({ input: "确认后改掉的新台词", voice: "onyx" });

    // 3. Video plan locked with First Frame A; physically delete file before dispatch -> PlanDriftError & 0 calls
    const pngAPath = path.join(base, "to-delete.png");
    writeFileSync(pngAPath, PNG_FIRST_FRAME_A);
    projects.importShotTakeFromPath({
      projectId: demo.project.id,
      shotId: shot.id,
      kind: "image",
      sourceFilePath: pngAPath,
    });
    const videoPlan = queue.preparePlan({ projectId: demo.project.id, shotId: shot.id, kind: "video" });
    expect(videoPlan.lockedInput.referenceMediaPath).toBeTruthy();

    const wsDir = projects.resolveProjectDir(demo.project.id)!;
    unlinkSync(path.join(wsDir, videoPlan.lockedInput.referenceMediaPath!));

    const videoPlanResult = queue.confirmAndRun(videoPlan);
    await expect(videoPlanResult).rejects.toThrow(PlanDriftError);
    await expect(videoPlanResult).rejects.toThrow(/首帧图文件已不存在/);
    await expect(queue.confirmAndRun(videoPlan)).rejects.toThrow(/重新预览并确认/);
    expect(videoCalls).toBe(0);
  });
});
