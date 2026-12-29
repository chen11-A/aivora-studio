import { expect, it, vi } from "vitest";
import { runLiveVideoProviderPreflight } from "./live-preprod-gate";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSecretVault } from "../auth/secret-vault";
import { OAuthManager } from "../auth/auth-manager";
import { ProjectStore } from "../storage/project-store";
import { GlobalConfigStore } from "../storage/global-store";
import { GenerationJobQueue } from "./job-queue";
import { probeComfyWorkerHealth } from "../providers/comfy-worker-adapter";
import { getWorkerCapabilities, rememberWorkerCapabilities } from "../providers/worker-capabilities";

it("requires an explicit first-frame plan before a worker request with unsupported references", () => {
  const base = { protocol: "comfy-worker", modelId: "wan2.2-i2v-5b", aspectRatio: "16:9" as const, durationSec: 4, hasFirstFrame: true, subjectImageCount: 2 };
  expect(runLiveVideoProviderPreflight({ ...base, videoGenMode: "multimodal_ref", hasReferenceVideo: true }).ok).toBe(false);
  expect(runLiveVideoProviderPreflight({ ...base, videoGenMode: "multimodal_ref", hasReferenceVideo: false }).ok).toBe(false);
  expect(runLiveVideoProviderPreflight({ ...base, videoGenMode: "first_frame", subjectImageCount: 0 }).ok).toBe(true);
});

it("expires capability declarations and isolates endpoints, credentials and models", () => {
  vi.useFakeTimers();
  try {
    rememberWorkerCapabilities("https://capability.test", "one", { version: "aivora-worker-capabilities-v1", models: [{ id: "model-a", video_inputs: ["reference_images"] }] });
    expect(getWorkerCapabilities("https://capability.test", "one", "model-a")?.referenceImages).toBe(true);
    expect(getWorkerCapabilities("https://capability.test", "two", "model-a")).toBeNull();
    expect(getWorkerCapabilities("https://another.test", "one", "model-a")).toBeNull();
    expect(getWorkerCapabilities("https://capability.test", "one", "model-b")).toBeNull();
    vi.advanceTimersByTime(300_001);
    expect(getWorkerCapabilities("https://capability.test", "one", "model-a")).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("blocks the real desktop plan before POST and accepts explicit first-frame re-planning", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-worker-plan-"));
  const projects = new ProjectStore(path.join(root, "ws"));
  const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
  const config = new GlobalConfigStore(path.join(root, "config"), vault);
  try {
    const provider = config.saveProvider({ name: "Worker", protocol: "comfy-worker", baseUrl: "https://worker.test", models: ["wan2.2-i2v-5b"], apiKey: "key", enabled: true });
    const catalog = config.getProviderCredentials(provider.id, "catalog")!;
    expect(config.saveProviderModelsIfUnchanged(catalog, provider.models)).toBe(true);
    config.updateRouting({ script: null, image: null, video: { source: "provider", sourceId: provider.id, modelId: "wan2.2-i2v-5b" }, tts: null });
    const ws = projects.createProject({ name: "Worker 模式", aspectRatio: "16:9" });
    const shotId = ws.shots[0]!.id;
    const png = path.join(root, "frame.png");
    writeFileSync(png, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64"));
    projects.importShotTakeFromPath({ projectId: ws.project.id, shotId, kind: "image", sourceFilePath: png });
    const referenceBytes = Buffer.from("test-reference-video-payload");
    writeFileSync(path.join(ws.dirPath, "assets", "ref.mp4"), referenceBytes);
    projects.updateShot({ projectId: ws.project.id, shotId, videoGenMode: "multimodal_ref", referenceVideoPath: "assets/ref.mp4" });
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined), async (url, init) => { sent.push({ url: String(url), body: JSON.parse(String(init?.body)) }); throw new Error("simulated interrupted submission"); });
    const blocked = queue.preparePlan({ projectId: ws.project.id, shotId, kind: "video" });
    expect(blocked.canRun).toBe(false);
    expect(blocked.blockingReason).toContain("首帧图生");
    await expect(queue.confirmAndRun(blocked)).rejects.toThrow();
    expect(sent).toHaveLength(0);
    await probeComfyWorkerHealth({ baseUrl: "https://worker.test", apiKey: "key" }, async () => Response.json({ gpu: "mock", models: ["wan2.2-i2v-5b"], aivora_capabilities: { version: "aivora-worker-capabilities-v1", models: [{ id: "wan2.2-i2v-5b", video_inputs: ["image_base64", "reference_images", "reference_video_base64"] }] } }));
    expect(config.getSnapshot().providers.find((item) => item.id === provider.id)?.workerCapabilities?.["wan2.2-i2v-5b"]?.referenceVideo).toBe(true);
    const declared = queue.preparePlan({ projectId: ws.project.id, shotId, kind: "video" });
    expect(declared.canRun).toBe(true);
    expect(getWorkerCapabilities("https://worker.test", "different-key", "wan2.2-i2v-5b")).toBeNull();
    rememberWorkerCapabilities("https://worker.test", "key", null);
    expect((await queue.confirmAndRun(declared)).ok).toBe(false);
    expect(sent).toHaveLength(0);
    rememberWorkerCapabilities("https://worker.test", "key", { version: "aivora-worker-capabilities-v1", models: [{ id: "wan2.2-i2v-5b", video_inputs: ["image_base64", "reference_images", "reference_video_base64"] }] });
    await queue.confirmAndRun(queue.preparePlan({ projectId: ws.project.id, shotId, kind: "video" }));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://worker.test/aivora/videos/submit");
    expect(sent[0]!.body.reference_images).toBeInstanceOf(Array);
    expect(sent[0]!.body.reference_video_base64).toBe(referenceBytes.toString("base64"));
    projects.updateShot({ projectId: ws.project.id, shotId, videoGenMode: "first_frame", referenceVideoPath: null });
    expect(queue.preparePlan({ projectId: ws.project.id, shotId, kind: "video" }).canRun).toBe(true);
    await probeComfyWorkerHealth({ baseUrl: "https://worker.test", apiKey: "key" }, async () =>
      Response.json({ ok: true, models: provider.models, aivora_capabilities: { version: "future" } }));
    expect(queue.preparePlan({ projectId: ws.project.id, shotId, kind: "video" }).canRun).toBe(false);
    expect(sent).toHaveLength(1);
  } finally { projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); }
});
