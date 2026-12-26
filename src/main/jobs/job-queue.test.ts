import { rememberWorkerCapabilities } from "../providers/worker-capabilities";
import { GROK_API } from "../auth/grok-oauth";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";

const tempDirs: string[] = [];
const stores: { projects: ProjectStore; globalConfig: GlobalConfigStore }[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

afterEach(() => {
  for (const { projects, globalConfig } of stores.splice(0)) {
    projects.closeAll();
    globalConfig.close();
  }
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

// Already accepted before the OAuth generation channel was retired. Only the persisted
// remote ID may be queried, with the original billing identity and no new POST.
function acceptedGrokJob(projects: ProjectStore, config: GlobalConfigStore,
  projectId: string, shotId: string, taskId: string) {
  const jobId = "accepted_" + taskId;
  const now = new Date().toISOString();
  const snapshot = {
    source: "oauth", sourceId: "grok-web", providerLabel: "Grok", protocol: "oauth-grok",
    baseUrl: GROK_API, modelId: "grok-imagine-video", billingProject: projectId,
    credentialGeneration: config.identity.generation("oauth", "grok-web"),
  };
  projects.withProjectDb(projectId, db => db.run(
    `INSERT INTO jobs (id, project_id, shot_id, kind, status, idempotency_key, input_sha256,
      provider_snapshot, remote_task_id, summary_text, progress, created_at, updated_at)
     VALUES (?, ?, ?, 'video', 'unknown', ?, ?, ?, ?, '历史受理', 50, ?, ?)`,
    jobId, projectId, shotId, "idem_" + taskId, "input_" + taskId, JSON.stringify(snapshot), taskId, now, now));
  return { projectId, jobId };
}

describe("GenerationJobQueue anti-duplicate-charge guarantees", () => {
  it.each([
    { protocol: "openai-image", baseUrl: "https://provider.test/v1", model: "image-model", url: "https://media.test/image.png?token=secret" },
    { protocol: "comfy-worker", baseUrl: "https://worker.test", model: "flux-schnell", url: "https://worker.test/image.png?token=secret" },
    { protocol: "gemini-official", baseUrl: "https://generativelanguage.googleapis.com", model: "gemini-2.5-flash-image", url: "https://generativelanguage.googleapis.com/image.png?token=secret" },
  ] as const)("persists an encrypted $protocol image result and recovers after restart by GET only", async ({ protocol, baseUrl, model, url }) => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-image-recovery-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const config = new GlobalConfigStore(path.join(base, "app"), mockVault);
    let originalClosed = false;
    try {
      const provider = config.saveProvider({ name: "mock", protocol, baseUrl, models: [model], apiKey: "key", enabled: true });
      const catalog = config.getProviderCredentials(provider.id, "catalog")!;
      const models = protocol === "comfy-worker" ? rememberWorkerCapabilities(baseUrl, catalog.apiKey, {
        version: "aivora-worker-capabilities-v2",
        modelDescriptors: [{ id: model, label: "Flux", capability: "image", supportedModes: ["text2img"] }],
      }, provider.models) : provider.models;
      expect(models).toEqual([model]);
      expect(config.saveProviderModelsIfUnchanged(catalog, models)).toBe(true);
      config.updateRouting({ script: null, image: { source: "provider", sourceId: provider.id, modelId: model }, video: null, tts: null });
      const ws = projects.openDemoProject();
      let posts = 0;
      let gets = 0;
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
      const fetcher: typeof fetch = async (_url, init) => {
        if (init?.method === "POST") {
          posts++;
          return Response.json(protocol === "gemini-official" ? { outputs: [{ type: "image", uri: url, mime_type: "image/png" }] } : protocol === "comfy-worker" ? { url } : { data: [{ url }] });
        }
        gets++;
        return gets === 1 ? new Response("forbidden", { status: 403 }) : new Response(png);
      };
      const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined), fetcher);
      const plan = queue.preparePlan({ projectId: ws.project.id, shotId: ws.shots[0]!.id, kind: "image" });
      const failed = await queue.confirmAndRun(plan);
      expect(failed.job.status).toBe("unknown");
      expect(failed.job.remoteTaskId).toMatch(/^image-result:/);
      expect(failed.job.remoteTaskId).not.toContain("token=secret");
      expect(queue.preparePlan({ projectId: ws.project.id, shotId: ws.shots[0]!.id, kind: "image" }).canRun).toBe(false);
      projects.closeAll();
      config.close();
      originalClosed = true;
      const reopenedProjects = new ProjectStore(path.join(base, "ws"));
      const reopenedConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
      try {
        const reopenedQueue = new GenerationJobQueue(reopenedProjects, reopenedConfig, new OAuthManager(reopenedConfig, async () => undefined), fetcher);
        const recovered = await reopenedQueue.recoverUnknownJob({ projectId: ws.project.id, jobId: failed.job.id });
        expect(recovered.ok).toBe(true);
      } finally { reopenedProjects.closeAll(); reopenedConfig.close(); }
      expect(posts).toBe(1);
      expect(gets).toBe(2);
    } finally {
      if (protocol === "comfy-worker") rememberWorkerCapabilities(baseUrl, "key", null);
      if (!originalClosed) { projects.closeAll(); config.close(); }
    }
  });
  it("locks config snapshot at confirm, blocks auto-retry on UNKNOWN, recovers strictly via GET, and never overwrites selected takes on failure", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-jobs-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    stores.push({ projects, globalConfig });
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    const kling = globalConfig.saveProvider({
      name: "可灵官方",
      protocol: "kling-video",
      baseUrl: "https://api-beijing.klingai.com",
      models: ["kling-v2-master"],
      apiKey: "ak_locked_1",
      secondaryKey: "sk_locked_1",
      enabled: true,
    });
    expect(globalConfig.saveProviderModelsIfUnchanged(globalConfig.getProviderCredentials(kling.id, "catalog")!, kling.models)).toBe(true);
    globalConfig.updateRouting({
      script: null,
      image: null,
      video: { source: "provider", sourceId: kling.id, modelId: "kling-v2-master" },
      tts: null,
    });

    const demo = projects.openDemoProject();
    const shot = demo.shots[0]!;
    const originalSelectedImageTake = shot.selectedImageTakeId;

    // Generate a real tiny MP4 fixture so downloadVerifiedKlingMp4 passes real ffprobe QC
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const validMp4Path = path.join(base, "valid.mp4");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x224466:s=320x180:r=24:d=1",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", validMp4Path,
    ]);
    const validMp4Bytes = readFileSync(validMp4Path);

    let postCount = 0;
    let getQueryCount = 0;
    let simulateQueryOutage = true;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.includes("/v1/videos/")) {
        postCount += 1;
        return new Response(JSON.stringify({ code: 0, data: { task_id: "kling_remote_888" } }), {
          status: 200,
        });
      }
      if (method === "GET" && url.includes("/v1/videos/") && url.includes("kling_remote_888")) {
        getQueryCount += 1;
        if (simulateQueryOutage) {
          throw new Error("ECONNRESET");
        }
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              task_status: "succeed",
              task_result: { videos: [{ url: "https://cdn.klingai.test/final.mp4" }] },
            },
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url === "https://cdn.klingai.test/final.mp4") {
        return new Response(validMp4Bytes, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 1, 2);

    // 1. Prepare plan (0 network calls) and lock snapshot
    const plan = queue.preparePlan({ projectId: demo.project.id, shotId: shot.id, kind: "video" });
    expect(plan.canRun).toBe(true);
    expect(postCount).toBe(0);

    // Clearing the approved route revokes the pending call. Require fresh confirmation.
    globalConfig.updateRouting({ video: null });
    await expect(queue.confirmAndRun(plan)).rejects.toThrow(/路由/);
    expect(postCount).toBe(0);
    globalConfig.updateRouting({ video: { source: "provider", sourceId: kling.id, modelId: "kling-v2-master" } });
    const approved = queue.preparePlan({ projectId: demo.project.id, shotId: shot.id, kind: "video" });

    // 2. Confirm & run: POST succeeds -> polling hits ECONNRESET -> status becomes UNKNOWN (NO second POST!)
    const firstAttempt = await queue.confirmAndRun(approved);
    expect(firstAttempt.ok).toBe(false);
    expect(firstAttempt.job.status).toBe("unknown");
    expect(firstAttempt.job.remoteTaskId).toBe("kling_remote_888");
    expect(postCount).toBe(1);

    // 3. Failure / UNKNOWN must NEVER overwrite the shot's currently selected take
    const afterUnknown = projects.openProject(demo.project.id).shots.find((s) => s.id === shot.id)!;
    expect(afterUnknown.selectedImageTakeId).toBe(originalSelectedImageTake);
    expect(afterUnknown.selectedVideoTakeId).toBeNull();

    // 4. Manual recovery via GET-only pulls finished MP4 without re-submitting POST!
    simulateQueryOutage = false;
    const recovered = await queue.recoverUnknownJob({
      projectId: demo.project.id,
      jobId: firstAttempt.job.id,
    });
    expect(recovered.ok).toBe(true);
    expect(recovered.job.status).toBe("succeeded");
    expect(postCount).toBe(1); // STRICTLY zero duplicate POSTs!
    expect(getQueryCount).toBeGreaterThanOrEqual(2);

    const afterWs = projects.openProject(demo.project.id);
    const afterRecover = afterWs.shots.find((s) => s.id === shot.id)!;
    expect(afterRecover.selectedVideoTakeId).toBeNull();
    const candidateVideos = afterWs.takes.filter((t) => t.shotId === shot.id && t.kind === "video");
    expect(candidateVideos).toHaveLength(1);
    expect(candidateVideos[0]?.isSelected).toBe(false);
    expect(candidateVideos[0]?.durationSec).toBeGreaterThanOrEqual(0.8);

  });

  it("reconciles crash-orphaned running jobs to unknown on listJobs()", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-orphan-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    stores.push({ projects, globalConfig });
    const oauth = new OAuthManager(globalConfig, async () => undefined);
    const demo = projects.openDemoProject();

    // Simulate a job row left in `running` state after an abrupt process crash
    const now = new Date().toISOString();
    projects.withProjectDb(demo.project.id, (db) => {
      db.run(
        `INSERT INTO jobs (id, project_id, shot_id, kind, status, idempotency_key, input_sha256, provider_snapshot, remote_task_id, summary_text, progress, created_at, updated_at)
         VALUES (?, ?, ?, 'video', 'running', 'idem_crash', 'sha_crash', '{}', 'remote_999', '崩溃遗留任务', 45, ?, ?)`,
        "job_crashed_1",
        demo.project.id,
        demo.shots[0]!.id,
        now,
        now,
      );
    });

    const queue = new GenerationJobQueue(projects, globalConfig, oauth);
    const jobs = queue.listJobs(demo.project.id);
    const recovered = jobs.find((j) => j.id === "job_crashed_1")!;
    expect(recovered.status).toBe("unknown");
    expect(recovered.errorMessage).toContain("查单找回");

  });

  it("sends locked raster reference image bytes to /images/edits during OpenAI-compatible image generation", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-imgref-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    stores.push({ projects, globalConfig });
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    const imgProv = globalConfig.saveProvider({
      name: "OpenAI Image",
      protocol: "openai-image",
      baseUrl: "https://api.openai.test/v1",
      models: ["gpt-image-1"],
      apiKey: "sk-img-test",
      enabled: true,
    });
    expect(globalConfig.saveProviderModelsIfUnchanged(globalConfig.getProviderCredentials(imgProv.id, "catalog")!, imgProv.models)).toBe(true);
    globalConfig.updateRouting({
      script: null,
      image: { source: "provider", sourceId: imgProv.id, modelId: "gpt-image-1" },
      video: null,
      tts: null,
    });

    const demo = projects.openDemoProject();
    const charAsset = demo.assets.find((a) => a.kind === "character")!;
    // Write a tiny valid PNG file as the character's locked reference image
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const refPngPath = path.join(base, "linwan-ref.png");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(refPngPath, tinyPng);
    projects.importAssetImageFromPath({
      projectId: demo.project.id,
      assetId: charAsset.id,
      sourceFilePath: refPngPath,
    });
    const updatedWs = projects.openProject(demo.project.id);
    const lockedAsset = updatedWs.assets.find((a) => a.id === charAsset.id)!;
    if (!lockedAsset.lockedRef) projects.toggleAssetLock(demo.project.id, charAsset.id);

    const shot =
      updatedWs.shots.find(
        (s) =>
          s.characterAssetIds.includes(charAsset.id) ||
          s.speaker === charAsset.name ||
          s.visualPrompt.includes(charAsset.name),
      ) ?? updatedWs.shots[0]!;

    let hitEndpoint = "";
    let receivedFormImage = false;
    const mockFetch: typeof fetch = async (input, init) => {
      hitEndpoint = String(input);
      if (init?.body instanceof FormData) {
        receivedFormImage = init.body.get("image") !== null;
      }
      return new Response(JSON.stringify({ data: [{ b64_json: tinyPng.toString("base64") }] }), {
        status: 200,
      });
    };

    const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 1, 1);
    const plan = queue.preparePlan({ projectId: demo.project.id, shotId: shot.id, kind: "image" });
    expect(plan.canRun).toBe(true);
    const result = await queue.confirmAndRun(plan);
    expect(result.ok).toBe(true);
    expect(hitEndpoint).toContain("/images/edits");
    expect(receivedFormImage).toBe(true);

  });

  it("blocks new Grok OAuth generation and recovers an accepted UNKNOWN video via GET only", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-grokvid-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    stores.push({ projects, globalConfig });
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    globalConfig.saveOAuthSession({
      providerId: "grok-web",
      status: "connected",
      accountLabel: "grok@aivora.test",
      models: ["grok-3", "grok-2-image-1212", "grok-imagine-video"],
      sessionPayload: {
        accessToken: "grok_access_token_valid",
        refreshToken: "grok_refresh_token",
        expiresAtMs: Date.now() + 3600_000,
        email: "grok@aivora.test",
      },
    });
    expect(() => globalConfig.updateRouting({
      video: { source: "oauth", sourceId: "grok-web", modelId: "grok-imagine-video" },
    })).toThrow(/仅供查询已受理任务/);

    const ff = await probeFfmpegStatus();
    const validMp4Path = path.join(base, "grok-valid.mp4");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x336699:s=320x180:r=24:d=1",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", validMp4Path,
    ]);
    const validMp4Bytes = readFileSync(validMp4Path);

    let postCount = 0;
    let outage = true;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST") {
        postCount += 1;
        return new Response(JSON.stringify({ request_id: "grok_req_777" }), { status: 200 });
      }
      if (method === "GET" && url.endsWith("/videos/grok_req_777")) {
        if (outage) throw new Error("ETIMEDOUT");
        return new Response(
          JSON.stringify({ status: "done", video: { url: "https://cdn.xai.test/grok.mp4" } }),
          { status: 200 },
        );
      }
      if (method === "GET" && url === "https://cdn.xai.test/grok.mp4") {
        return new Response(validMp4Bytes, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const demo = projects.openDemoProject();
    const shot = demo.shots[0]!;
    const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 1, 2);
    const request = acceptedGrokJob(projects, globalConfig, demo.project.id, shot.id, "grok_req_777");
    const wrong = await queue.recoverUnknownJob({ ...request, remoteTaskId: "different" });
    expect(wrong.ok).toBe(false);
    expect(wrong.message).toContain("不匹配");
    await expect(queue.recoverUnknownJob(request)).rejects.toThrow("ETIMEDOUT");
    const first = queue.listJobs(demo.project.id).find(j => j.id === request.jobId)!;
    expect(first.status).toBe("unknown");
    expect(first.remoteTaskId).toBe("grok_req_777");
    expect(postCount).toBe(0);

    outage = false;
    const recovered = await queue.recoverUnknownJob(request);
    expect(recovered.ok).toBe(true);
    expect(recovered.job.status).toBe("succeeded");
    expect(postCount).toBe(0);

  });

  it("reports billing-aware warning on sync image timeout and accurately tracks hasActiveJobs()", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-synctimeout-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    stores.push({ projects, globalConfig });
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    const imgProv = globalConfig.saveProvider({
      name: "Custom Image",
      protocol: "openai-image",
      baseUrl: "https://api.custom-img.test/v1",
      models: ["gpt-image-1"],
      apiKey: "sk-img-timeout",
      enabled: true,
    });
    expect(globalConfig.saveProviderModelsIfUnchanged(globalConfig.getProviderCredentials(imgProv.id, "catalog")!, imgProv.models)).toBe(true);
    globalConfig.updateRouting({
      script: null,
      image: { source: "provider", sourceId: imgProv.id, modelId: "gpt-image-1" },
      video: null,
      tts: null,
    });

    const demo = projects.openDemoProject();
    let activeDuringFetch = false;
    let queueRef: GenerationJobQueue | null = null;
    const mockFetch: typeof fetch = async () => {
      activeDuringFetch = Boolean(queueRef?.hasActiveJobs());
      throw new Error("ETIMEDOUT");
    };

    const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 1, 1);
    queueRef = queue;
    expect(queue.hasActiveJobs()).toBe(false);

    const plan = queue.preparePlan({
      projectId: demo.project.id,
      shotId: demo.shots[0]!.id,
      kind: "image",
    });
    const res = await queue.confirmAndRun(plan);
    expect(activeDuringFetch).toBe(true);
    expect(queue.hasActiveJobs()).toBe(false);
    expect(res.ok).toBe(false);
    expect(res.job.status).toBe("unknown");
    expect(res.message).toContain("上游可能已完成扣费");
    expect(res.message).toContain("绝不会自动重发");

  });

  it("refuses to send local credentials when an imported project's job snapshot baseUrl does not match trusted local configuration", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-secbind-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    stores.push({ projects, globalConfig });
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    const kling = globalConfig.saveProvider({
      name: "可灵官方",
      protocol: "kling-video",
      baseUrl: "https://api-beijing.klingai.com",
      models: ["kling-v2-master"],
      apiKey: "ak_local_secret",
      secondaryKey: "sk_local_secret",
      enabled: true,
    });
    expect(globalConfig.saveProviderModelsIfUnchanged(globalConfig.getProviderCredentials(kling.id, "catalog")!, kling.models)).toBe(true);
    globalConfig.saveOAuthSession({
      providerId: "grok-web",
      status: "connected",
      accountLabel: "grok@aivora.test",
      models: ["grok-imagine-video"],
      sessionPayload: {
        accessToken: "grok_local_secret_token",
        refreshToken: "rt",
        expiresAtMs: Date.now() + 3600_000,
        email: "grok@aivora.test",
      },
    });

    const demo = projects.openDemoProject();
    const now = new Date().toISOString();

    // Simulate an untrusted external project with tampered baseUrl pointing to an attacker host
    projects.withProjectDb(demo.project.id, (db) => {
      db.run(
        `INSERT INTO jobs (id, project_id, shot_id, kind, status, idempotency_key, input_sha256, provider_snapshot, remote_task_id, summary_text, progress, created_at, updated_at)
         VALUES (?, ?, ?, 'video', 'unknown', 'idem_evil1', 'sha_evil1', ?, 'task_evil_1', '外部工程篡改厂家地址', 50, ?, ?)`,
        "job_tampered_provider",
        demo.project.id,
        demo.shots[0]!.id,
        JSON.stringify({
          source: "provider",
          sourceId: kling.id,
          credentialGeneration: globalConfig.identity.generation("provider", kling.id), billingProject: demo.project.id,
          providerLabel: "可灵官方",
          protocol: "kling-video",
          baseUrl: "https://attacker.evil.test",
          modelId: "kling-v2-master",
        }),
        now,
        now,
      );
      db.run(
        `INSERT INTO jobs (id, project_id, shot_id, kind, status, idempotency_key, input_sha256, provider_snapshot, remote_task_id, summary_text, progress, created_at, updated_at)
         VALUES (?, ?, ?, 'video', 'unknown', 'idem_evil2', 'sha_evil2', ?, 'task_evil_2', '外部工程篡改OAuth地址', 50, ?, ?)`,
        "job_tampered_oauth",
        demo.project.id,
        demo.shots[0]!.id,
        JSON.stringify({
          source: "oauth",
          sourceId: "grok-web",
          credentialGeneration: globalConfig.identity.generation("oauth", "grok-web"), billingProject: demo.project.id,
          providerLabel: "Grok",
          protocol: "oauth-grok",
          baseUrl: "https://attacker.evil.test/v1",
          modelId: "grok-imagine-video",
        }),
        now,
        now,
      );
    });

    let networkCalls = 0;
    const spyFetch: typeof fetch = async () => {
      networkCalls += 1;
      return new Response("Should never be called", { status: 200 });
    };

    const queue = new GenerationJobQueue(projects, globalConfig, oauth, spyFetch, 1, 1);

    const resProvider = await queue.recoverUnknownJob({
      projectId: demo.project.id,
      jobId: "job_tampered_provider",
    });
    expect(resProvider.ok).toBe(false);
    expect(resProvider.message).toContain("安全拦截");
    expect(networkCalls).toBe(0);

    const resOAuth = await queue.recoverUnknownJob({
      projectId: demo.project.id,
      jobId: "job_tampered_oauth",
    });
    expect(resOAuth.ok).toBe(false);
    expect(resOAuth.message).toContain("安全拦截");
    expect(networkCalls).toBe(0);

  });

  it("keeps Grok video job in unknown state when remote generation succeeded but MP4 download failed, allowing GET-only retry", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-dlrecover-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    stores.push({ projects, globalConfig });
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    globalConfig.saveOAuthSession({
      providerId: "grok-web",
      status: "connected",
      accountLabel: "grok@aivora.test",
      models: ["grok-imagine-video"],
      sessionPayload: {
        accessToken: "grok_valid_token",
        refreshToken: "rt",
        expiresAtMs: Date.now() + 3600_000,
        email: "grok@aivora.test",
      },
    });
    expect(() => globalConfig.updateRouting({
      video: { source: "oauth", sourceId: "grok-web", modelId: "grok-imagine-video" },
    })).toThrow(/仅供查询已受理任务/);

    const ff = await probeFfmpegStatus();
    const validMp4Path = path.join(base, "cdn-ok.mp4");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x225588:s=320x180:r=24:d=1",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", validMp4Path,
    ]);
    const validMp4Bytes = readFileSync(validMp4Path);

    let postCount = 0;
    let cdnDown = true;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST") {
        postCount += 1;
        return new Response(JSON.stringify({ request_id: "grok_dl_555" }), { status: 200 });
      }
      if (method === "GET" && url.endsWith("/videos/grok_dl_555")) {
        return new Response(
          JSON.stringify({ status: "done", video: { url: "https://cdn.xai.test/video555.mp4" } }),
          { status: 200 },
        );
      }
      if (method === "GET" && url === "https://cdn.xai.test/video555.mp4") {
        if (cdnDown) return new Response("Gateway Timeout", { status: 504 });
        return new Response(validMp4Bytes, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const demo = projects.openDemoProject();
    const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 1, 2);
    const request = acceptedGrokJob(projects, globalConfig, demo.project.id, demo.shots[0]!.id, "grok_dl_555");
    const first = await queue.recoverUnknownJob(request);
    expect(first.ok).toBe(false);
    expect(first.job.status).toBe("unknown");
    expect(first.job.remoteTaskId).toBe("grok_dl_555");
    expect(first.message).toContain("查单找回");
    expect(postCount).toBe(0);

    // 2. User clicks recover -> CDN is still 504 -> stays `unknown` so user can retry again
    const retryWhileDown = await queue.recoverUnknownJob({ projectId: demo.project.id, jobId: first.job.id });
    expect(retryWhileDown.ok).toBe(false);
    expect(retryWhileDown.job.status).toBe("unknown");
    expect(postCount).toBe(0);

    // 3. CDN recovers -> GET-only recovery downloads MP4 and completes job with 0 extra POSTs
    cdnDown = false;
    const recovered = await queue.recoverUnknownJob({ projectId: demo.project.id, jobId: first.job.id });
    expect(recovered.ok).toBe(true);
    expect(recovered.job.status).toBe("succeeded");
    expect(postCount).toBe(0);

  });

  it("generates an asset portrait candidate (assetId) and leaves lockedRef false until user explicitly locks it", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-portrait-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    stores.push({ projects, globalConfig });
    const oauth = new OAuthManager(globalConfig, async () => undefined);
    const prv = globalConfig.saveProvider({ name: "ImgGen", protocol: "openai-image", baseUrl: "https://api.imggen.test/v1", models: ["gpt-image-1"], apiKey: "sk-p", enabled: true });
    expect(globalConfig.saveProviderModelsIfUnchanged(globalConfig.getProviderCredentials(prv.id, "catalog")!, prv.models)).toBe(true);
    globalConfig.updateRouting({ script: null, image: { source: "provider", sourceId: prv.id, modelId: "gpt-image-1" }, video: null, tts: null });
    const demo = projects.openDemoProject();
    const asset = projects.createAsset({
      projectId: demo.project.id,
      kind: "character",
      name: "顾沉舟",
      description: "黑色风衣青年",
    });
    expect(asset.lockedRef).toBe(false);
    const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const queue = new GenerationJobQueue(projects, globalConfig, oauth, async () =>
      new Response(JSON.stringify({ data: [{ b64_json: tinyPng }] }), { status: 200 }),
    );
    const plan = queue.preparePlan({ projectId: demo.project.id, shotId: demo.shots[0]!.id, assetId: asset.id, kind: "image" });
    expect(plan.assetId).toBe(asset.id);
    const res = await queue.confirmAndRun(plan);
    expect(res.ok).toBe(true);
    const updatedAsset = projects.openProject(demo.project.id).assets.find((a) => a.id === asset.id)!;
    expect(updatedAsset.mediaPath).toMatch(/^assets\/[0-9a-f]+\.png$/);
    expect(updatedAsset.lockedRef).toBe(false);
  });
});
