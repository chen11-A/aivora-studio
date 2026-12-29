import { createHash } from "node:crypto";
import type { AspectRatio } from "../../shared/types/domain";
import type { ProviderTestResult } from "../../shared/types/jobs";
import { saveContentAddressedBytes } from "../storage/cas-file";
import {
  assertWorkerImage,
  rememberWorkerCapabilities,
  workerSupportsControlChannel,
  workerVideoCapabilityError,
} from "./worker-capabilities";
import { registryCacheKey, WORKER_CAPS_V1, WORKER_CAPS_V2 } from "./worker-capability-registry";
import {
  AmbiguousRemoteError,
  downloadVerifiedRemoteMp4,
  pollAsyncVideoTask,
} from "./video-task-runtime";

export type ComfyWorkerHealth = {
  ok: boolean;
  gpuName: string | null;
  models: string[];
  latencyMs: number;
  message: string;
};

export type ComfyWorkerVideoQuery = {
  taskId: string;
  status: "queued" | "running" | "succeeded" | "failed";
  progress: number;
  downloadUrl: string | null;
  errorMessage: string | null;
};

function cleanBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function authHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

function diagnoseComfyError(status: number, bodyText: string): string {
  const snippet = bodyText.slice(0, 160).trim();
  if (status === 401 || status === 403) {
    return `ComfyUI 算力令牌无效，请核对 Colab/本机打印的 Bearer Token (HTTP ${status})`;
  }
  if (status === 404 || status === 502 || status === 503 || status === 530) {
    return `未连通 ComfyUI Worker（可能 Colab 临时隧道已过期或尚未就绪，HTTP ${status}）`;
  }
  return `ComfyUI Worker 返回 HTTP ${status}${snippet ? `：${snippet}` : ""}`;
}

const currentProbes = new Map<string, symbol>();

export async function probeComfyWorkerHealth(
  input: { baseUrl: string; apiKey: string },
  fetcher: typeof fetch = fetch,
): Promise<ComfyWorkerHealth> {
  const started = Date.now();
  const key = registryCacheKey(input.baseUrl, input.apiKey);
  const probe = Symbol();
  currentProbes.set(key, probe);
  rememberWorkerCapabilities(input.baseUrl, input.apiKey, null);
  try {
    const res = await fetcher(`${cleanBase(input.baseUrl)}/aivora/health`, {
      method: "GET",
      redirect: "error",
      headers: authHeaders(input.apiKey),
      signal: AbortSignal.timeout(15_000),
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      return {
        ok: false,
        gpuName: null,
        models: [],
        latencyMs,
        message: diagnoseComfyError(res.status, await res.text().catch(() => "")),
      };
    }
    const json = (await res.json().catch(() => null)) as {
      ok?: boolean; comfy_reachable?: boolean; gpu?: unknown; gpu_name?: unknown;
      models?: unknown; not_ready?: Record<string, unknown>;
      aivora_capabilities?: { version?: unknown };
    };
    if (currentProbes.get(key) !== probe) throw new Error("本次探测已被新的连接检查取代，请查看最新结果。");
    const version = json?.aivora_capabilities?.version;
    if (version !== WORKER_CAPS_V1 && version !== WORKER_CAPS_V2)
      throw new Error("缺少兼容的 Worker 契约版本（支持 v1 和 v2）。请同步更新 Worker 与配套模块，再刷新目录。");
    if (((version === WORKER_CAPS_V2 || json.ok !== undefined) && json.ok !== true) ||
        (json.comfy_reachable !== undefined && json.comfy_reachable !== true))
      throw new Error("ComfyUI 尚未就绪，请检查 Worker 与 ComfyUI 的连接并刷新目录。");
    if (!Array.isArray(json.models) || !json.models.length ||
        json.models.some(id => typeof id !== "string" || (json.not_ready && Object.hasOwn(json.not_ready, id))))
      throw new Error("未取得有效的就绪模型清单，请检查权重、工作流和节点后刷新目录。");
    const gpu = json.gpu || json.gpu_name;
    const gpuName = typeof gpu === "string" && gpu.trim() ? gpu.trim() : "GPU Worker";
    const models = rememberWorkerCapabilities(input.baseUrl, input.apiKey, json.aivora_capabilities, json.models);
    if (!models.length) throw new Error("就绪模型缺少兼容的输入声明，请更新 Worker 与工作流后刷新目录。");
    return {
      ok: true,
      gpuName,
      models,
      latencyMs,
      message: `已连通 ${gpuName}（${version === WORKER_CAPS_V1 ? "v1" : "v2"} · ${models.length} 个兼容模型 · ${latencyMs}ms）`,
    };
  } catch (err) {
    return {
      ok: false,
      gpuName: null,
      models: [],
      latencyMs: Date.now() - started,
      message: `无法连接 ComfyUI Worker：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (currentProbes.get(key) === probe) currentProbes.delete(key);
  }
}

export async function testComfyWorkerConnectivity(
  input: { providerId: string; baseUrl: string; apiKey: string },
  fetcher: typeof fetch = fetch,
): Promise<ProviderTestResult> {
  const health = await probeComfyWorkerHealth(
    { baseUrl: input.baseUrl, apiKey: input.apiKey },
    fetcher,
  );
  return {
    ok: health.ok,
    providerId: input.providerId,
    latencyMs: health.latencyMs,
    message: health.message,
  };
}

export async function runComfyWorkerImage(
  input: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    prompt: string;
    negativePrompt?: string;
    aspectRatio: AspectRatio;
    projectDir: string;
    referenceImageBase64?: string | null;
    controlType?: "depth" | "openpose" | "canny" | null;
    controlImageBase64?: string | null;
    onRemoteImageUrl?: (url: string) => void;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  assertWorkerImage(input);
  if (input.controlType || input.controlImageBase64) {
    if (
      !input.controlType ||
      !input.controlImageBase64 ||
      !workerSupportsControlChannel(input.baseUrl, input.apiKey, input.modelId, "image", input.controlType)
    ) {
      throw new Error("Worker 未验证此控制通道，请先核对输入方式。");
    }
  }
  let res: Response;
  try {
    res = await fetcher(`${cleanBase(input.baseUrl)}/aivora/images/generate`, {
      method: "POST",
      redirect: "error",
      headers: authHeaders(input.apiKey, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        model: input.modelId,
        prompt: input.prompt,
        negative_prompt: input.negativePrompt || "",
        aspect_ratio: input.aspectRatio,
        reference_image_base64: input.referenceImageBase64 ?? null,
        ...(input.controlType && input.controlImageBase64
          ? { control_type: input.controlType, control_image_base64: input.controlImageBase64 }
          : {}),
      }),
      signal: AbortSignal.timeout(180_000),
    });
  } catch (err) {
    throw new Error(
      `ComfyUI 生图请求超时或断连（${err instanceof Error ? err.message : String(err)}），请检查 Colab/算力端运行状态。`,
    );
  }
  if (!res.ok) {
    throw new Error(diagnoseComfyError(res.status, await res.text().catch(() => "")));
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  let bytes: Buffer;
  if (contentType.includes("image/")) {
    bytes = Buffer.from(await res.arrayBuffer());
  } else {
    const json = (await res.json().catch(() => ({}))) as {
      b64_json?: string;
      image_base64?: string;
      url?: string;
    };
    const b64 = json.b64_json || json.image_base64;
    if (b64) {
      bytes = Buffer.from(b64, "base64");
    } else if (json.url) {
      const targetUrl = json.url.startsWith("http")
        ? json.url
        : `${cleanBase(input.baseUrl)}${json.url.startsWith("/") ? "" : "/"}${json.url}`;
      if (new URL(targetUrl).origin !== new URL(input.baseUrl).origin) throw new Error("安全拦截：Worker 图片地址不属于已授权的接收地址");
      input.onRemoteImageUrl?.(targetUrl);
      const imgRes = await fetcher(targetUrl, {
        headers: authHeaders(input.apiKey),
        signal: AbortSignal.timeout(60_000),
      });
      if (!imgRes.ok) throw new Error(`下载 ComfyUI 生成图片失败 (HTTP ${imgRes.status})`);
      bytes = Buffer.from(await imgRes.arrayBuffer());
    } else {
      throw new Error("ComfyUI Worker 未返回有效图片数据");
    }
  }
  if (bytes.length < 64) throw new Error("ComfyUI 返回的图片数据为空");

  const saved = saveContentAddressedBytes(input.projectDir, bytes, ".png");
  return { mediaPath: saved.mediaPath, mediaSha256: saved.mediaSha256 };
}

export async function submitComfyWorkerVideo(
  input: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    prompt: string;
    negativePrompt?: string;
    durationSec: number;
    aspectRatio: AspectRatio;
    imageBase64?: string | null;
    referenceVideoBase64?: string | null;
    referenceImages?: Array<{ base64: string; mime: string }>;
    controlVideoBase64?: string | null;
    controlMaskBase64?: string | null;
    depthVideoBase64?: string | null;
    openposeVideoBase64?: string | null;
    cannyVideoBase64?: string | null;
    cameraTrajectoryJson?: string | null;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ taskId: string; receipt: {
  payload: string; prompt: string; durationSec: number; images: string[]; primary: string | null; video: string | null;
} }> {
  if (input.controlMaskBase64 || input.cameraTrajectoryJson) {
    throw new Error("Worker 未验证此控制通道，请先核对输入方式。");
  }
  const controlChecks: Array<[string | null | undefined, "depth" | "openpose" | "canny" | "control_video"]> = [
    [input.depthVideoBase64, "depth"],
    [input.openposeVideoBase64, "openpose"],
    [input.cannyVideoBase64, "canny"],
    [input.controlVideoBase64, "control_video"],
  ];
  for (const [payload, channel] of controlChecks) {
    if (payload && !workerSupportsControlChannel(input.baseUrl, input.apiKey, input.modelId, "video", channel)) {
      throw new Error("Worker 未验证此控制通道，请先核对输入方式。");
    }
  }
  const issue = workerVideoCapabilityError(input.baseUrl, input.apiKey, input.modelId, {
    videoGenMode: input.referenceImages?.length || input.referenceVideoBase64 ? "multimodal_ref" : "first_frame",
    referenceItems: input.referenceImages, hasReferenceVideo: !!input.referenceVideoBase64, hasPrimary: !!input.imageBase64,
  });
  if (issue) throw new Error(issue);
  let res: Response;
  const body = JSON.stringify({
        model: input.modelId,
        prompt: input.prompt,
        negative_prompt: input.negativePrompt || "",
        duration_sec: input.durationSec,
        aspect_ratio: input.aspectRatio,
        image_base64: input.imageBase64 ?? null,
        ...(input.referenceVideoBase64 ? { reference_video_base64: input.referenceVideoBase64 } : {}),
        ...(input.referenceImages && input.referenceImages.length > 0 ? { reference_images: input.referenceImages } : {}),
        ...(input.depthVideoBase64 ? { depth_video_base64: input.depthVideoBase64 } : {}),
        ...(input.openposeVideoBase64 ? { openpose_video_base64: input.openposeVideoBase64 } : {}),
        ...(input.cannyVideoBase64 ? { canny_video_base64: input.cannyVideoBase64 } : {}),
        ...(input.controlVideoBase64 ? { control_video_base64: input.controlVideoBase64 } : {}),
      });
  try {
    res = await fetcher(`${cleanBase(input.baseUrl)}/aivora/videos/submit`, {
      method: "POST",
      redirect: "error",
      headers: authHeaders(input.apiKey, { "Content-Type": "application/json" }),
      body,
      signal: AbortSignal.timeout(45_000),
    });
  } catch (err) {
    throw new AmbiguousRemoteError(
      `提交 ComfyUI 视频任务时连接中断（${err instanceof Error ? err.message : String(err)}），已保留任务记录防止重复排队，请确认 Worker 状态后手动查单。`,
    );
  }
  const rawText = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(diagnoseComfyError(res.status, rawText));
  }
  const json = JSON.parse(rawText || "{}") as { task_id?: string; id?: string };
  const taskId = json.task_id || json.id;
  if (!taskId) {
    throw new AmbiguousRemoteError("ComfyUI Worker 提交成功但未返回 task_id，已标记为状态未知。");
  }
  const digest = (data: string, format: "utf8" | "base64" = "utf8") =>
    createHash("sha256").update(data, format).digest("hex");
  return { taskId, receipt: {
    payload: digest(body), prompt: digest(input.prompt), durationSec: input.durationSec,
    primary: input.imageBase64 ? digest(input.imageBase64, "base64") : null,
    images: (input.referenceImages ?? []).map(image => digest(image.base64, "base64")),
    video: input.referenceVideoBase64 ? digest(input.referenceVideoBase64, "base64") : null,
  } };
}

export async function queryComfyWorkerVideo(
  input: { baseUrl: string; apiKey: string; taskId: string },
  fetcher: typeof fetch = fetch,
): Promise<ComfyWorkerVideoQuery> {
  const endpoint = `${cleanBase(input.baseUrl)}/aivora/videos/status/${encodeURIComponent(input.taskId)}`;
  let res: Response;
  try {
    res = await fetcher(endpoint, {
      method: "GET",
      headers: authHeaders(input.apiKey),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new AmbiguousRemoteError(
      `查询 ComfyUI 任务（${input.taskId}）断连（若 Colab 临时隧道已重启，请在模型中心更新地址后重试）：${err instanceof Error ? err.message : String(err)}`,
      input.taskId,
    );
  }
  const rawText = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(diagnoseComfyError(res.status, rawText));
  }
  const json = JSON.parse(rawText || "{}") as {
    status?: string;
    progress?: number;
    download_url?: string;
    video_url?: string;
    error?: string;
  };
  const raw = (json.status ?? "running").toLowerCase();
  const status: ComfyWorkerVideoQuery["status"] =
    raw === "succeeded" || raw === "succeed" || raw === "completed"
      ? "succeeded"
      : raw === "failed" || raw === "error"
        ? "failed"
        : raw === "queued"
          ? "queued"
          : "running";
  const downloadPath =
    json.download_url || json.video_url || `/aivora/videos/download/${encodeURIComponent(input.taskId)}`;
  const downloadUrl = downloadPath.startsWith("http")
    ? downloadPath
    : `${cleanBase(input.baseUrl)}${downloadPath.startsWith("/") ? "" : "/"}${downloadPath}`;
  return {
    taskId: input.taskId,
    status,
    progress: typeof json.progress === "number" ? json.progress : 50,
    downloadUrl: status === "succeeded" ? downloadUrl : null,
    errorMessage: json.error ?? null,
  };
}

export async function downloadVerifiedComfyVideo(
  input: { downloadUrl: string; apiKey: string; projectDir: string },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  return downloadVerifiedRemoteMp4(
    {
      url: input.downloadUrl,
      projectDir: input.projectDir,
      headers: authHeaders(input.apiKey),
      minBytes: 1024,
      httpErrorPrefix: "下载 ComfyUI 生成视频失败",
      emptyMessage: "下载到的视频文件过小或为空",
      invalidStreamMessage: "ComfyUI 下载的视频文件不含有效视频流",
    },
    fetcher,
  );
}

export async function pollAndDownloadComfyWorkerVideo(
  input: {
    baseUrl: string;
    apiKey: string;
    taskId: string;
    projectDir: string;
    onProgress?: (percent: number) => void;
    pollIntervalMs?: number;
    maxPollRounds?: number;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  return pollAsyncVideoTask<string>({
    taskId: input.taskId,
    providerLabel: "ComfyUI 视频",
    pollIntervalMs: input.pollIntervalMs ?? 5000,
    maxPollRounds: input.maxPollRounds ?? 180,
    onProgress: input.onProgress,
    query: async () => {
      const status = await queryComfyWorkerVideo(
        { baseUrl: input.baseUrl, apiKey: input.apiKey, taskId: input.taskId },
        fetcher,
      );
      if (status.status === "succeeded" && status.downloadUrl) {
        return { state: "succeeded", payload: status.downloadUrl };
      }
      if (status.status === "failed") {
        return {
          state: "failed",
          errorMessage: `ComfyUI 视频生成失败：${status.errorMessage || "远端返回失败状态"}`,
        };
      }
      return { state: "pending", progressPct: Math.min(90, Math.max(20, status.progress)) };
    },
    download: (downloadUrl) =>
      downloadVerifiedComfyVideo(
        { downloadUrl, apiKey: input.apiKey, projectDir: input.projectDir },
        fetcher,
      ),
  });
}
