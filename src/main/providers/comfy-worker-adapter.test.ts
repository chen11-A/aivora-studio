import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { GenerationJobQueue } from "../jobs/job-queue";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { probeComfyWorkerHealth, runComfyWorkerImage, submitComfyWorkerVideo } from "./comfy-worker-adapter";
import { getWorkerCapabilities } from "./worker-capabilities";
import { fetchRemoteProviderModels } from "./openai-compat-adapter";
import { prepareReferenceImageForUpload } from "./ref-image-injector";

const tempDirs: string[] = [];

// Keep the Python worker's distinction between static descriptors and ready workflows.
function workerHealth() {
  return {
    ok: true, comfy_reachable: true,
    gpu: "NVIDIA L4, 24576 MiB",
    models: ["flux-schnell", "wan2.2-i2v-5b"],
    aivora_capabilities: {
      version: "aivora-worker-capabilities-v2", referenceImages: true, referenceVideo: true,
      modelDescriptors: [
        { id: "wan2.1-vace", label: "VACE", capability: "video", supportedModes: ["first_frame", "multimodal_ref"],
          supportsReferenceImages: true, supportsReferenceVideo: true },
        { id: "wan2.2-i2v-5b", label: "Wan", capability: "video", supportedModes: ["first_frame"] },
        { id: "flux-schnell", label: "Flux", capability: "image", supportedModes: ["text2img"] },
      ],
    },
  };
}

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("ComfyUI GPU Worker adapter, model fetching, and >4MB reference image auto-compression", () => {
  it("probes /aivora/health with Bearer auth and fetches models cleanly", async () => {
    let seenAuth = "";
    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      seenAuth = headers?.Authorization ?? "";
      return Response.json(workerHealth());
    };

    const health = await probeComfyWorkerHealth(
      { baseUrl: "https://demo.trycloudflare.com/", apiKey: "tok_32chars_secret" },
      mockFetch,
    );
    expect(health.ok).toBe(true);
    expect(health.gpuName).toContain("L4");
    expect(health.models).toEqual(["flux-schnell", "wan2.2-i2v-5b"]);
    expect(seenAuth).toBe("Bearer tok_32chars_secret");

    const fetched = await fetchRemoteProviderModels(
      { protocol: "comfy-worker", baseUrl: "https://demo.trycloudflare.com", apiKey: "tok_32chars_secret" },
      mockFetch,
    );
    expect(fetched.ok).toBe(true);
    expect(fetched.models).toEqual(["flux-schnell", "wan2.2-i2v-5b"]);
  });

  it("checks v2 ready workflows and exact upload fields before generation", async () => {
    const client = { baseUrl: "https://contract.test", apiKey: "test" };
    const input = { ...client, prompt: "abc", modelId: "wan2.2-i2v-5b", durationSec: 4, aspectRatio: "16:9" as const };
    const post = vi.fn<typeof fetch>(async () => Response.json({ task_id: "job" }));
    const health = await probeComfyWorkerHealth(client, async () => Response.json(workerHealth()));
    expect(health.ok).toBe(true);
    expect(getWorkerCapabilities(client.baseUrl, client.apiKey, input.modelId))
      .toEqual({ referenceImages: false, referenceVideo: false });
    await expect(submitComfyWorkerVideo({ ...input, modelId: "wan2.1-vace" }, post)).rejects.toThrow("未验证");
    await expect(submitComfyWorkerVideo({ ...input, referenceVideoBase64: "AQ==" }, post)).rejects.toThrow("参考输入");
    await expect(submitComfyWorkerVideo({ ...input, depthVideoBase64: "AQ==" }, post)).rejects.toThrow("控制通道");
    await expect(runComfyWorkerImage({ ...input, modelId: "flux-schnell", projectDir: ".", referenceImageBase64: "AQ==" }, post))
      .rejects.toThrow("图像输入");
    expect(post).not.toHaveBeenCalled();
    await expect(submitComfyWorkerVideo({ ...input, imageBase64: "AQ==" }, post)).resolves.toMatchObject({ taskId: "job" });
    expect(post).toHaveBeenCalledOnce();
    expect(JSON.parse(String(post.mock.calls[0]![1]?.body))).toEqual({
      model: input.modelId, prompt: "abc", negative_prompt: "", duration_sec: 4, aspect_ratio: "16:9", image_base64: "AQ==",
    });
  });

  it.each([
    { aivora_capabilities: undefined },
    { aivora_capabilities: { ...workerHealth().aivora_capabilities, version: "aivora-worker-capabilities-v3" } },
    { aivora_capabilities: { ...workerHealth().aivora_capabilities, modelDescriptors:
      [...workerHealth().aivora_capabilities.modelDescriptors, ...workerHealth().aivora_capabilities.modelDescriptors] } },
    { ok: false }, { ok: undefined }, { comfy_reachable: false }, { models: [] }, { not_ready: { "flux-schnell": ["missing"] } },
  ])("revokes the last known contract when the next HTTP 200 is incompatible (%#)", async override => {
    const client = { baseUrl: "https://revoked.test", apiKey: "test" };
    await probeComfyWorkerHealth(client, async () => Response.json(workerHealth()));
    const failed = await probeComfyWorkerHealth(client, async () => Response.json({ ...workerHealth(), ...override }));
    expect(failed).toMatchObject({ ok: false, models: [] });
    expect(failed.message).toContain("刷新目录");
    const post = vi.fn(async () => Response.json({ task_id: "unexpected" }));
    const input = { ...client, prompt: "abc", aspectRatio: "16:9" as const };
    await expect(submitComfyWorkerVideo({ ...input, modelId: "wan2.2-i2v-5b", durationSec: 4 }, post)).rejects.toThrow("未验证");
    await expect(runComfyWorkerImage({ ...input, modelId: "flux-schnell", projectDir: "." }, post)).rejects.toThrow("待核");
    expect(post).not.toHaveBeenCalled();
  });

  it("does not let a late older probe restore a superseded worker", async () => {
    const client = { baseUrl: "https://changed.test", apiKey: "test" };
    let finish!: (r: Response) => void;
    const slow = probeComfyWorkerHealth(client, () => new Promise<Response>(resolve => { finish = resolve; }));
    await probeComfyWorkerHealth(client, async () => Response.json({}));
    finish(Response.json(workerHealth()));
    expect((await slow).ok).toBe(false);
    expect(getWorkerCapabilities(client.baseUrl, client.apiKey, "wan2.2-i2v-5b")).toBeNull();
  });

  it("runs ComfyUI Worker image + async video + GET-only UNKNOWN recovery end-to-end", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-comfy-"));
    tempDirs.push(base);
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);

    const sampleMp4 = path.join(base, "comfy.mp4");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x336699:s=320x180:r=24:d=1",
      "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", sampleMp4,
    ]);
    const validMp4Bytes = readFileSync(sampleMp4);
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );

    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    const oauth = new OAuthManager(globalConfig, async () => undefined);
    const worker = globalConfig.saveProvider({
      name: "Colab L4",
      protocol: "comfy-worker",
      baseUrl: "https://l4-demo.trycloudflare.com",
      models: ["flux-schnell", "wan2.2-i2v-5b"],
      apiKey: "secret-colab-token",
      enabled: true,
    });
    const catalog = globalConfig.getProviderCredentials(worker.id, "catalog")!;
    const health = await probeComfyWorkerHealth(
      { baseUrl: worker.baseUrl, apiKey: catalog.apiKey }, async () => Response.json(workerHealth()),
    );
    expect(globalConfig.saveProviderModelsIfUnchanged(catalog, health.models)).toBe(true);
    globalConfig.updateRouting({
      script: null,
      image: { source: "provider", sourceId: worker.id, modelId: "flux-schnell" },
      video: { source: "provider", sourceId: worker.id, modelId: "wan2.2-i2v-5b" },
      tts: null,
    });

    const demo = projects.createProject({ name: "Worker 兼容性", aspectRatio: "16:9" });
    const shotId = demo.shots[0]!.id;
    let videoPostCount = 0;
    let videoReady = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = init?.headers as Record<string, string> | undefined;
      if (headers?.Authorization !== "Bearer secret-colab-token") {
        return new Response("unauthorized", { status: 401 });
      }
      if (method === "POST" && url.endsWith("/aivora/images/generate")) {
        return new Response(tinyPng, { status: 200, headers: { "content-type": "image/png" } });
      }
      if (method === "POST" && url.endsWith("/aivora/videos/submit")) {
        videoPostCount += 1;
        return new Response(JSON.stringify({ task_id: "comfy_job_01" }), { status: 200 });
      }
      if (method === "GET" && url.endsWith("/aivora/videos/status/comfy_job_01")) {
        return new Response(
          JSON.stringify(
            videoReady
              ? { status: "succeeded", progress: 100, download_url: "/aivora/videos/download/comfy_job_01" }
              : { status: "running", progress: 45 },
          ),
          { status: 200 },
        );
      }
      if (method === "GET" && url.endsWith("/aivora/videos/download/comfy_job_01")) {
        return new Response(validMp4Bytes, { status: 200, headers: { "content-type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    };

    const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 1, 1);

    // 1. Generate first-frame image via ComfyUI Worker
    const imgPlan = queue.preparePlan({ projectId: demo.project.id, shotId, kind: "image" });
    const imgRes = await queue.confirmAndRun(imgPlan);
    expect(imgRes.ok).toBe(true);

    // 2. Submit video -> times out polling -> UNKNOWN with task_id preserved
    const vidPlan = queue.preparePlan({ projectId: demo.project.id, shotId, kind: "video" });
    const vidRes = await queue.confirmAndRun(vidPlan);
    expect(vidRes.ok).toBe(false);
    expect(vidRes.job.status).toBe("unknown");
    expect(vidRes.job.remoteTaskId).toBe("comfy_job_01");
    expect(videoPostCount).toBe(1);

    // 3. Recover strictly via GET once finished -> downloads authenticated MP4
    videoReady = true;
    const recovered = await queue.recoverUnknownJob({ projectId: demo.project.id, jobId: vidRes.job.id });
    expect(recovered.ok).toBe(true);
    expect(recovered.job.status).toBe("succeeded");
    expect(videoPostCount).toBe(1);

    projects.closeAll();
    globalConfig.close();
  });

  it("auto-compresses oversized reference images via bundled FFmpeg when exceeding threshold", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-refcompress-"));
    tempDirs.push(base);
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);

    const bigPng = path.join(base, "huge.png");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "testsrc2=size=2400x1350:rate=1",
      "-frames:v", "1", bigPng,
    ]);

    // Trigger compression by passing a low threshold (e.g. 50 KB) against our ~2400x1350 PNG
    const result = await prepareReferenceImageForUpload(bigPng, 50 * 1024);
    expect(result).not.toBeNull();
    expect(result!.compressed).toBe(true);
    expect(result!.mime).toBe("image/jpeg");
    expect(Buffer.from(result!.base64, "base64").length).toBeLessThan(readFileSync(bigPng).length);

    // Small file below threshold stays uncompressed
    const tinyPath = path.join(base, "small.png");
    writeFileSync(
      tinyPath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const untouched = await prepareReferenceImageForUpload(tinyPath);
    expect(untouched?.compressed).toBe(false);
    expect(untouched?.mime).toBe("image/png");
  });

  it("parses Colab one-click AIVORA-COMFY connection code and plain URL+Token paste", async () => {
    const { parseComfyConnectCode } = await import("../../shared/comfy-connect");
    const payload = {
      url: "https://warm-sky.trycloudflare.com/",
      token: "tok_abc1234567890",
      models: ["flux-schnell", "wan2.2-i2v-5b"],
      name: "Google Colab GPU 算力",
    };
    const code = `AIVORA-COMFY::${Buffer.from(JSON.stringify(payload), "utf8").toString("base64")}`;
    const parsed = parseComfyConnectCode(code);
    expect(parsed).toEqual({
      baseUrl: "https://warm-sky.trycloudflare.com",
      apiKey: "tok_abc1234567890",
      models: ["flux-schnell", "wan2.2-i2v-5b"],
      suggestedName: "Google Colab GPU 算力",
    });

    const plain = parseComfyConnectCode(
      "Base URL: https://alt-tunnel.trycloudflare.com\nAccess Token: sec_9988776655",
    );
    expect(plain?.baseUrl).toBe("https://alt-tunnel.trycloudflare.com");
    expect(plain?.apiKey).toBe("sec_9988776655");

    expect(parseComfyConnectCode("not-a-valid-code")).toBeNull();
  });

  it("dispatches ControlNet depth/openpose/canny payloads only when declared in /aivora/health", async () => {
    const baseDir = mkdtempSync(path.join(tmpdir(), "aivora-comfy-cn-"));
    tempDirs.push(baseDir);
    const client = { baseUrl: "https://controlnet.test", apiKey: "cn-token" };
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const cnHealth = {
      ok: true,
      comfy_reachable: true,
      gpu: "NVIDIA L4, 24576 MiB",
      models: ["flux-controlnet", "wan2.1-vace"],
      aivora_capabilities: {
        version: "aivora-worker-capabilities-v2",
        referenceImages: true,
        referenceVideo: true,
        modelDescriptors: [
          {
            id: "flux-controlnet",
            label: "Flux ControlNet",
            capability: "image",
            supportedModes: ["text2img", "img2img"],
            supportsReferenceImages: true,
            maxReferenceImages: 2,
            supportedControlPasses: ["openpose", "depth"],
          },
          {
            id: "wan2.1-vace",
            label: "Wan2.1 VACE ControlNet",
            capability: "video",
            supportedModes: ["first_frame"],
            supportedControlPasses: ["depth", "openpose", "canny"],
          },
        ],
      },
    };
    const health = await probeComfyWorkerHealth(client, async () => Response.json(cnHealth));
    expect(health.ok).toBe(true);

    const post = vi.fn<typeof fetch>(async (url) => {
      if (String(url).includes("/images/generate")) {
        return new Response(tinyPng, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return Response.json({ task_id: "cn_job_1" });
    });

    // Undeclared canny pass on image model is rejected fail-closed with 0 requests
    await expect(
      runComfyWorkerImage(
        {
          ...client,
          modelId: "flux-controlnet",
          prompt: "hero",
          aspectRatio: "16:9",
          projectDir: baseDir,
          controlType: "canny",
          controlImageBase64: "AQ==",
        },
        post,
      ),
    ).rejects.toThrow("控制通道");
    expect(post).not.toHaveBeenCalled();

    // Declared openpose pass on image model dispatches control_type + control_image_base64
    await runComfyWorkerImage(
      {
        ...client,
        modelId: "flux-controlnet",
        prompt: "hero",
        aspectRatio: "16:9",
        projectDir: baseDir,
        controlType: "openpose",
        controlImageBase64: "AQID",
      },
      post,
    );
    expect(JSON.parse(String(post.mock.calls[0]![1]?.body))).toMatchObject({
      model: "flux-controlnet",
      control_type: "openpose",
      control_image_base64: "AQID",
    });

    // Declared depth/openpose/canny video control passes dispatch cleanly
    await submitComfyWorkerVideo(
      {
        ...client,
        modelId: "wan2.1-vace",
        prompt: "sword slash",
        durationSec: 4,
        aspectRatio: "16:9",
        imageBase64: "AQ==",
        depthVideoBase64: "REVQVEg=",
        openposeVideoBase64: "UE9TRQ==",
        cannyVideoBase64: "Q0FOTlk=",
      },
      post,
    );
    expect(JSON.parse(String(post.mock.calls[1]![1]?.body))).toMatchObject({
      model: "wan2.1-vace",
      depth_video_base64: "REVQVEg=",
      openpose_video_base64: "UE9TRQ==",
      canny_video_base64: "Q0FOTlk=",
    });
  });
});
