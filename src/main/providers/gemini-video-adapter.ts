/**
 * Google Gemini Official Async Video Adapter (Interactions API `background: true`).
 * Supports submit -> GET poll -> verified MP4 download via bundled `ffprobe` -> GET-only UNKNOWN recovery.
 */
import type { AspectRatio } from "../../shared/types/domain";
import type { VideoQualityTier } from "../../shared/types/jobs";
import { fetchGeminiApi, fetchGeminiMediaBytes } from "./gemini-http";
import { checkModelPolicy } from "./model-registry";
import { validateGeminiOmniContract } from "./provider-preflight";
import {
  AmbiguousRemoteError,
  pollAsyncVideoTask,
  saveAndVerifyMp4Bytes,
} from "./video-task-runtime";

type VideoContentBlock = {
  type?: string;
  data?: string;
  uri?: string;
  mime_type?: string;
  mimeType?: string;
};

type VideoInteractionPayload = {
  id?: string;
  status?: string;
  outputs?: VideoContentBlock[];
  steps?: Array<{ content?: VideoContentBlock[] }>;
};

// Only allow fixed labels and an HTTP status through the persisted job error boundary.
function safeTransportDetail(err: unknown): string {
  const message = err instanceof Error ? err.message : "";
  const status = /\bHTTP ([1-5]\d\d)\b/.exec(message)?.[1];
  const blocked = message.includes("安全拦截") ? "安全拦截" : "";
  if (status) return `${blocked}（HTTP ${status}）`;
  // The shared poller recognizes 网关 as a transient GET failure.
  return blocked || "网关或网络请求异常";
}

export type GeminiVideoQueryResult = {
  status: "succeeded" | "failed" | "pending" | "missing_media";
  videoUri: string | null;
  videoBase64: string | null;
  errorMessage: string | null;
  rawStatus: string;
};

function collectBlocks(payload: VideoInteractionPayload): VideoContentBlock[] {
  const blocks: VideoContentBlock[] = [];
  if (Array.isArray(payload.outputs)) blocks.push(...payload.outputs);
  if (Array.isArray(payload.steps)) {
    for (const step of payload.steps) {
      if (Array.isArray(step?.content)) blocks.push(...step.content);
    }
  }
  return blocks;
}

export async function submitGeminiVideoTask(
  input: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    prompt: string;
    aspectRatio: AspectRatio;
    durationSec?: number;
    qualityTier?: VideoQualityTier;
    imageBase64?: string | null;
    imageMime?: string;
    lastFrameBase64?: string | null;
    lastFrameMime?: string;
    referenceImages?: Array<{ base64: string; mime: string }>;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ taskId: string }> {
  const policy = checkModelPolicy(input.modelId);
  if (!policy.allowed) {
    throw new Error(policy.reason);
  }
  const mediaParts: Array<Record<string, unknown>> = [];
  if (input.referenceImages && input.referenceImages.length > 0) {
    for (const ref of input.referenceImages.slice(0, 6)) {
      mediaParts.push({ type: "image", data: ref.base64, mime_type: ref.mime || "image/jpeg" });
    }
  } else {
    if (input.imageBase64) {
      mediaParts.push({ type: "image", data: input.imageBase64, mime_type: input.imageMime || "image/jpeg" });
    }
    if (input.lastFrameBase64) {
      mediaParts.push({ type: "image", data: input.lastFrameBase64, mime_type: input.lastFrameMime || "image/jpeg" });
    }
  }
  const contentInput =
    mediaParts.length > 0 ? [...mediaParts, { type: "text", text: input.prompt }] : input.prompt;

  const responseFormat: Record<string, unknown> = { type: "video", aspect_ratio: input.aspectRatio };
  if (input.modelId === "gemini-omni-1.2-flash") {
    // An omitted duration would silently bill for the provider's 10-second default.
    if (input.durationSec === undefined || !Number.isInteger(input.durationSec)) {
      throw new Error("Gemini Omni 视频需要明确的整数秒时长，已阻止提交。");
    }
    const contract = validateGeminiOmniContract({
      modelId: input.modelId,
      durationSec: input.durationSec,
      hasFirstFrame: Boolean(input.imageBase64),
      hasLastFrame: Boolean(input.lastFrameBase64),
      subjectImageCount: input.referenceImages?.length,
    });
    if (!contract.ok) throw new Error(contract.reason);
    responseFormat.duration = `${input.durationSec}s`;
    if (input.qualityTier) responseFormat.resolution = input.qualityTier === "draft" ? "360p" : "720p";
  } else if (input.durationSec && Number.isFinite(input.durationSec) && input.durationSec >= 3) {
    responseFormat.duration = `${Math.round(input.durationSec)}s`;
  }

  let res: Response;
  try {
    res = await fetchGeminiApi(
      {
        baseUrl: input.baseUrl,
        pathAndQuery: "/v1beta/interactions",
        apiKey: input.apiKey,
        method: "POST",
        body: {
          model: input.modelId,
          background: true,
          input: contentInput,
          response_format: responseFormat,
          stream: false,
        },
        timeoutMs: 45_000,
      },
      fetcher,
    );
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("安全拦截")) {
      throw new Error("安全拦截：请检查 Gemini 服务地址和 HTTPS 配置。");
    }
    throw new AmbiguousRemoteError(
      `Gemini 视频提交状态待核实，${safeTransportDetail(err)}，为防重复扣费已暂停自动重试。`,
    );
  }
  if (res.status >= 500 || res.status === 408) {
    throw new AmbiguousRemoteError(`Gemini 提交状态待核实（HTTP ${res.status}），请勿重新提交。`);
  }
  if (!res.ok) {
    throw new Error(`Gemini 视频提交失败 (HTTP ${res.status})`);
  }
  const payload = (await res.json().catch(() => null)) as VideoInteractionPayload | null;
  if (typeof payload?.id !== "string" || !payload.id.trim() || (input.apiKey.trim() && payload.id.includes(input.apiKey.trim()))) {
    throw new AmbiguousRemoteError("Gemini 已返回接收响应，但缺少可查任务号，已暂停自动重试；请先核对远端任务和费用。");
  }
  return { taskId: payload.id };
}

export async function queryGeminiVideoTask(
  input: { baseUrl: string; apiKey: string; taskId: string },
  fetcher: typeof fetch = fetch,
): Promise<GeminiVideoQueryResult> {
  const res = await fetchGeminiApi(
    {
      baseUrl: input.baseUrl,
      pathAndQuery: `/v1beta/interactions/${encodeURIComponent(input.taskId)}`,
      apiKey: input.apiKey,
      method: "GET",
      timeoutMs: 20_000,
    },
    fetcher,
  ).catch((err: unknown) => { throw new Error(`Gemini 查单失败，${safeTransportDetail(err)}`); });
  if (!res.ok) {
    throw new Error(`Gemini 查单失败 (HTTP ${res.status})`);
  }
  const payload = (await res.json().catch(() => null)) as VideoInteractionPayload | null;
  if (!payload) throw new Error("Gemini 查单响应无法解析。");
  const status = typeof payload.status === "string" ? payload.status.toLowerCase() : "";
  const rawStatus = ["queued", "in_progress", "pending", "completed", "incomplete", "failed", "cancelled", "requires_action"].includes(status)
    ? status : "unknown";
  if (rawStatus === "failed" || rawStatus === "cancelled") {
    return {
      status: "failed",
      videoUri: null,
      videoBase64: null,
      errorMessage: `Gemini 视频任务未完成（${rawStatus}）`,
      rawStatus,
    };
  }
  if (rawStatus === "completed" || rawStatus === "incomplete") {
    const vidBlock = collectBlocks(payload).find(
      (b) => b?.type === "video" || (typeof b?.mime_type === "string" && b.mime_type.startsWith("video/")) ||
        (typeof b?.mimeType === "string" && b.mimeType.startsWith("video/")),
    );
    const videoUri = typeof vidBlock?.uri === "string" ? vidBlock.uri : null;
    const videoBase64 = typeof vidBlock?.data === "string" ? vidBlock.data : null;
    if (rawStatus !== "completed" || !(videoUri || videoBase64)) {
      return {
        status: "missing_media", videoUri: null, videoBase64: null,
        errorMessage: rawStatus === "completed" ? "远端已完成但没有返回视频" : "远端未完整完成，未采用部分输出",
        rawStatus,
      };
    }
    return { status: "succeeded", videoUri, videoBase64, errorMessage: null, rawStatus };
  }
  return { status: "pending", videoUri: null, videoBase64: null, errorMessage: null, rawStatus };
}

export async function downloadVerifiedGeminiVideo(
  input: {
    baseUrl: string;
    apiKey: string;
    videoUri: string | null;
    videoBase64: string | null;
    projectDir: string;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  let bytes: Buffer;
  if (input.videoBase64) {
    bytes = Buffer.from(input.videoBase64, "base64");
  } else if (input.videoUri) {
    bytes = await fetchGeminiMediaBytes(
      { uri: input.videoUri, baseUrl: input.baseUrl, apiKey: input.apiKey },
      fetcher,
    ).catch((err: unknown) => { throw new Error(`Gemini 视频下载失败，${safeTransportDetail(err)}`); });
  } else {
    throw new Error("Gemini 响应缺少视频下载地址或数据");
  }
  return saveAndVerifyMp4Bytes({
    bytes,
    projectDir: input.projectDir,
    minBytes: 1024,
    emptyMessage: "Gemini 返回的视频文件为空或损坏",
    invalidStreamMessage: "Gemini 拉回的视频缺少有效视频流",
  }).catch(() => { throw new Error("Gemini 视频文件校验或保存失败，请检查文件和存储空间。"); });
}

export async function pollAndDownloadGeminiVideo(
  input: {
    baseUrl: string;
    apiKey: string;
    taskId: string;
    projectDir: string;
    pollIntervalMs: number;
    maxPollRounds: number;
    onProgress?: (percent: number) => void;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  return pollAsyncVideoTask<{ videoUri: string | null; videoBase64: string | null }>({
    taskId: input.taskId,
    providerLabel: "Gemini ",
    pollIntervalMs: input.pollIntervalMs,
    maxPollRounds: input.maxPollRounds,
    onProgress: input.onProgress,
    query: async () => {
      const s = await queryGeminiVideoTask(
        { baseUrl: input.baseUrl, apiKey: input.apiKey, taskId: input.taskId },
        fetcher,
      );
      if (s.status === "failed") {
        return { state: "failed", errorMessage: s.errorMessage || "Gemini 视频生成失败" };
      }
      if (s.status === "missing_media") {
        throw new AmbiguousRemoteError(`${s.errorMessage}；已保留任务号，请查单核实，切勿重发。`, input.taskId);
      }
      if (s.status === "succeeded") {
        return { state: "succeeded", payload: { videoUri: s.videoUri, videoBase64: s.videoBase64 } };
      }
      return { state: "pending" };
    },
    download: (payload) =>
      downloadVerifiedGeminiVideo(
        {
          baseUrl: input.baseUrl,
          apiKey: input.apiKey,
          videoUri: payload.videoUri,
          videoBase64: payload.videoBase64,
          projectDir: input.projectDir,
        },
        fetcher,
      ),
  });
}
