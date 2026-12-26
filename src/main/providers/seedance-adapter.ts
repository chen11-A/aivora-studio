import type { AspectRatio } from "../../shared/types/domain";
import type { ProviderTestResult } from "../../shared/types/jobs";
import {
  AmbiguousRemoteError,
  downloadVerifiedRemoteMp4,
  pollAsyncVideoTask,
} from "./video-task-runtime";

export type SeedanceQueryResult = {
  taskId: string;
  status: "queued" | "running" | "succeeded" | "failed";
  videoUrl: string | null;
  lastFrameUrl?: string | null;
  errorMessage: string | null;
};

export function normalizeSeedanceBaseUrl(baseUrl: string): string {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (clean.endsWith("/api/v3")) return clean;
  return `${clean}/api/v3`;
}

export function isSeedanceExtendedModel(modelId: string): boolean {
  return /^(?:doubao-)?seedance-2-[56](?:-|$)/i.test(modelId);
}

export function clampSeedanceDurationSec(modelId: string, durationSec: number): number {
  const maxSec = isSeedanceExtendedModel(modelId) ? 30 : 15;
  return Math.max(4, Math.min(maxSec, Math.ceil(durationSec || 5)));
}

function diagnoseSeedanceError(status: number, bodyText: string): string {
  const snippet = bodyText.slice(0, 180).trim();
  if (status === 401 || status === 403) {
    return `火山方舟 API Key 无效或未开通模型权限 (HTTP ${status})`;
  }
  if (status === 404) {
    return `未找到模型接入点或接口地址有误，请检查 Model ID / ep-... (HTTP 404)`;
  }
  if (status === 429) {
    return `火山方舟触发限流或额度不足 (HTTP 429)`;
  }
  return `即梦 Seedance 接口返回 HTTP ${status}${snippet ? `：${snippet}` : ""}`;
}

/**
 * Zero-cost connectivity & auth check against Volcengine Ark.
 * Uses strictly read-only GET requests (never creates a billable video task).
 */
export async function testSeedanceConnectivity(
  input: { providerId: string; baseUrl: string; apiKey: string },
  fetcher: typeof fetch = fetch,
): Promise<ProviderTestResult> {
  const started = Date.now();
  if (!input.apiKey.trim()) {
    return {
      ok: false,
      providerId: input.providerId,
      latencyMs: 0,
      message: "尚未填写火山方舟 API Key，请先保存密钥。",
    };
  }
  const apiRoot = normalizeSeedanceBaseUrl(input.baseUrl);
  try {
    const res = await fetcher(`${apiRoot}/contents/generations/tasks?page_size=1`, {
      method: "GET",
      headers: { Authorization: `Bearer ${input.apiKey.trim()}`, "Accept-Encoding": "identity" },
      signal: AbortSignal.timeout(15_000),
    });
    const latencyMs = Date.now() - started;
    if (res.ok) {
      return {
        ok: true,
        providerId: input.providerId,
        latencyMs,
        message: `即梦 Seedance（火山方舟）接口连通正常（${latencyMs}ms）`,
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        providerId: input.providerId,
        latencyMs,
        message: diagnoseSeedanceError(res.status, await res.text().catch(() => "")),
      };
    }
    // Fallback read-only GET /models for relay gateways that don't expose list tasks
    const fallback = await fetcher(`${apiRoot}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${input.apiKey.trim()}`, "Accept-Encoding": "identity" },
      signal: AbortSignal.timeout(15_000),
    });
    const totalLatency = Date.now() - started;
    if (fallback.ok) {
      return {
        ok: true,
        providerId: input.providerId,
        latencyMs: totalLatency,
        message: `火山方舟接口鉴权通过（${totalLatency}ms）`,
      };
    }
    return {
      ok: false,
      providerId: input.providerId,
      latencyMs: totalLatency,
      message: diagnoseSeedanceError(fallback.status, await fallback.text().catch(() => "")),
    };
  } catch (err) {
    return {
      ok: false,
      providerId: input.providerId,
      latencyMs: Date.now() - started,
      message: `火山方舟网络连接失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function submitSeedanceVideoTask(
  input: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    prompt: string;
    durationSec: number;
    aspectRatio: AspectRatio;
    videoGenMode?: "first_frame" | "first_last" | "multimodal_ref";
    imageBase64?: string | null;
    imageMime?: string;
    lastFrameBase64?: string | null;
    lastFrameMime?: string;
    referenceImages?: Array<{ base64: string; mime: string }>;
    referenceVideoBase64?: string | null;
    referenceVideoMime?: string;
    generateAudio?: boolean;
    resolution?: "480p" | "720p" | "1080p" | "4k";
    /** Seedance 2.5/2.6 low-cost 480p draft preview mode (`draft: true`). */
    draft?: boolean;
    /** Upgrade a previously generated 480p draft task into full 1080p/4k render (`type: "draft_task"`). */
    draftTaskId?: string | null;
    /** Request native lossless last-frame PNG URL in task completion payload. */
    returnLastFrame?: boolean;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ taskId: string }> {
  const apiRoot = normalizeSeedanceBaseUrl(input.baseUrl);
  const endpoint = `${apiRoot}/contents/generations/tasks`;
  const duration = clampSeedanceDurationSec(input.modelId, input.durationSec);
  const mode = input.videoGenMode ?? (input.lastFrameBase64 ? "first_last" : "first_frame");

  if ((input.draft || input.draftTaskId?.trim() || input.returnLastFrame || input.resolution === "4k") &&
      !isSeedanceExtendedModel(input.modelId)) throw new Error("当前型号未启用扩展视频参数。");
  if (input.draftTaskId?.trim() && (input.draft || input.imageBase64 || input.lastFrameBase64 ||
      input.referenceImages?.length || input.referenceVideoBase64)) throw new Error("样片升档不能混用其他参考素材。");
  const content: Array<Record<string, unknown>> = [];
  let hasFrameAnchor = false;
  if (input.draftTaskId?.trim()) {
    content.push({ type: "draft_task", draft_task: { id: input.draftTaskId.trim() } });
  } else {
    content.push({ type: "text", text: input.prompt });
    if (mode === "multimodal_ref") {
      for (const ref of (input.referenceImages ?? []).slice(0, 9)) {
        content.push({
          type: "image_url",
          image_url: { url: `data:${ref.mime || "image/jpeg"};base64,${ref.base64}` },
          role: "reference_image",
        });
      }
      if (input.referenceVideoBase64) {
        const vMime = input.referenceVideoMime || "video/mp4";
        content.push({
          type: "video_url",
          video_url: { url: `data:${vMime};base64,${input.referenceVideoBase64}` },
          role: "reference_video",
        });
      }
    } else {
      if (input.imageBase64) {
        hasFrameAnchor = true;
        const mime = input.imageMime || "image/jpeg";
        content.push({
          type: "image_url",
          image_url: { url: `data:${mime};base64,${input.imageBase64}` },
          role: "first_frame",
        });
      }
      if (mode === "first_last" && input.lastFrameBase64 && input.imageBase64) {
        const lastMime = input.lastFrameMime || "image/jpeg";
        content.push({
          type: "image_url",
          image_url: { url: `data:${lastMime};base64,${input.lastFrameBase64}` },
          role: "last_frame",
        });
      }
    }
  }

  const body: Record<string, unknown> = {
    model: input.modelId || "doubao-seedance-2-0-260128",
    content,
    watermark: false,
  };
  if (!input.draftTaskId?.trim()) {
    body.ratio = hasFrameAnchor ? "adaptive" : input.aspectRatio;
    body.duration = duration;
  }
  if (input.draft && !input.draftTaskId?.trim()) {
    body.draft = true;
    body.resolution = "480p";
  } else if (input.resolution) {
    body.resolution = input.resolution;
  }
  if (input.returnLastFrame) {
    body.return_last_frame = true;
  }
  if (input.generateAudio !== undefined) {
    body.generate_audio = input.generateAudio;
  }

  let res: Response;
  try {
    res = await fetcher(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.apiKey.trim()}`,
        "Content-Type": "application/json",
        "Accept-Encoding": "identity",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(35_000),
    });
  } catch (err) {
    throw new AmbiguousRemoteError(
      `提交即梦 Seedance 任务时网络中断或超时（${err instanceof Error ? err.message : String(err)}），为防重复扣费已停止自动重试，请核对后查单找回。`,
    );
  }

  const rawText = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(diagnoseSeedanceError(res.status, rawText));
  }
  const json = JSON.parse(rawText || "{}") as {
    id?: string;
    task_id?: string;
    data?: { id?: string; task_id?: string };
  };
  const taskId = json.id || json.task_id || json.data?.id || json.data?.task_id;
  if (!taskId) {
    throw new AmbiguousRemoteError(
      "即梦 Seedance 提交响应成功但未解析到任务 ID，为防重复扣费已标记为状态未知，请前往火山方舟控制台核对任务号后手动查单。",
    );
  }
  return { taskId };
}

/**
 * Strictly GET-only status lookup against Volcengine Ark Content Generation Tasks API.
 */
export async function querySeedanceVideoTask(
  input: { baseUrl: string; apiKey: string; taskId: string },
  fetcher: typeof fetch = fetch,
): Promise<SeedanceQueryResult> {
  const apiRoot = normalizeSeedanceBaseUrl(input.baseUrl);
  const endpoint = `${apiRoot}/contents/generations/tasks/${encodeURIComponent(input.taskId)}`;

  let res: Response;
  try {
    res = await fetcher(endpoint, {
      method: "GET",
      headers: { Authorization: `Bearer ${input.apiKey.trim()}`, "Accept-Encoding": "identity" },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new AmbiguousRemoteError(
      `查询即梦任务（${input.taskId}）网络中断，请稍后手动查单找回：${err instanceof Error ? err.message : String(err)}`,
      input.taskId,
    );
  }

  const rawText = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(diagnoseSeedanceError(res.status, rawText));
  }
  const json = JSON.parse(rawText || "{}") as {
    id?: string;
    status?: string;
    content?: { video_url?: string; last_frame_url?: string };
    output?: { video_url?: string; last_frame_url?: string };
    error?: { message?: string } | string;
    message?: string;
  };
  const rawStatus = (json.status ?? "running").toLowerCase();
  const status: SeedanceQueryResult["status"] =
    rawStatus === "succeeded" || rawStatus === "succeed" || rawStatus === "completed"
      ? "succeeded"
      : rawStatus === "failed" || rawStatus === "cancelled" || rawStatus === "expired"
        ? "failed"
        : rawStatus === "queued"
          ? "queued"
          : "running";

  const videoUrl = json.content?.video_url ?? json.output?.video_url ?? null;
  const lastFrameUrl = json.content?.last_frame_url ?? json.output?.last_frame_url ?? null;
  const errorMessage =
    typeof json.error === "string"
      ? json.error
      : json.error?.message ?? json.message ?? null;

  return { taskId: input.taskId, status, videoUrl, lastFrameUrl, errorMessage };
}

export async function pollAndDownloadSeedanceVideo(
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
    providerLabel: "即梦 Seedance ",
    pollIntervalMs: input.pollIntervalMs ?? 5000,
    maxPollRounds: input.maxPollRounds ?? 120,
    onProgress: input.onProgress,
    query: async () => {
      const status = await querySeedanceVideoTask(
        { baseUrl: input.baseUrl, apiKey: input.apiKey, taskId: input.taskId },
        fetcher,
      );
      if (status.status === "succeeded" && status.videoUrl) {
        return { state: "succeeded", payload: status.videoUrl };
      }
      if (status.status === "failed") {
        return {
          state: "failed",
          errorMessage: `即梦 Seedance 任务失败：${status.errorMessage || "远端返回失败状态"}`,
        };
      }
      return { state: "pending" };
    },
    download: (videoUrl) =>
      downloadVerifiedRemoteMp4(
        { url: videoUrl, projectDir: input.projectDir, httpErrorPrefix: "拉回即梦视频失败" },
        fetcher,
      ),
  });
}
