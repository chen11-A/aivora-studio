import { createHmac } from "node:crypto";
import type { AspectRatio } from "../../shared/types/domain";
import {
  AmbiguousRemoteError,
  downloadVerifiedRemoteMp4,
  pollAsyncVideoTask,
} from "./video-task-runtime";

export { AmbiguousRemoteError } from "./video-task-runtime";

export type KlingVideoMode = "text2video" | "image2video";

export type KlingSubmitResult = {
  taskId: string;
  mode: KlingVideoMode;
};

export type KlingQueryResult = {
  taskId: string;
  status: "submitted" | "processing" | "succeed" | "failed";
  videoUrl: string | null;
  errorMessage: string | null;
};

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/**
 * Pure-Node HS256 JWT signer for Kling official API.
 * Sets `nbf = now - 5` to absorb minor client/server clock skew.
 */
export function signKlingJwt(
  accessKey: string,
  secretKey: string,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  if (!accessKey.trim() || !secretKey.trim()) {
    throw new Error("可灵官方 API 需要同时填写 Access Key 与 Secret Key");
  }
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({
      iss: accessKey.trim(),
      exp: nowSec + 1800,
      nbf: nowSec - 5,
    }),
  );
  const signature = createHmac("sha256", secretKey.trim())
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function isKlingV3OrLater(modelId: string): boolean {
  return /^kling-v[34](?:[.-]|$)/i.test(modelId);
}

export function clampKlingDurationStr(modelId: string, durationSec: number): string {
  if (isKlingV3OrLater(modelId)) {
    const maxSec = /kling-v4/i.test(modelId) ? 30 : 15;
    return String(Math.max(3, Math.min(maxSec, Math.ceil(durationSec || 5))));
  }
  return durationSec > 5.05 ? "10" : "5";
}

export async function submitKlingVideoTask(
  input: {
    baseUrl: string;
    accessKey: string;
    secretKey: string;
    modelId: string;
    prompt: string;
    negativePrompt?: string;
    durationSec: number;
    aspectRatio: AspectRatio;
    imageBase64?: string | null;
    imageTailBase64?: string | null;
    qualityMode?: "std" | "pro" | "4k";
    /** Native audio control for Kling 3.0 / 4.0 (`"native"` | `"off"`). */
    audio?: "native" | "off";
    /** Multi-subject Elements reference images for Kling 3.0 / 4.0. */
    elementImages?: string[];
  },
  fetcher: typeof fetch = fetch,
): Promise<KlingSubmitResult> {
  if (/lip[-_ ]?sync/i.test(input.modelId)) throw new Error("对口型路由不能提交视频生成任务。");
  if ((input.elementImages?.length ?? 0) > 4) throw new Error("可灵最多支持 4 张主体参考图，请明确选择。");
  const token = signKlingJwt(input.accessKey, input.secretKey);
  const mode: KlingVideoMode = input.imageBase64 ? "image2video" : "text2video";
  const endpoint = `${normalizeBaseUrl(input.baseUrl)}/v1/videos/${mode}`;
  const modelName = input.modelId || "kling-v2-master";
  const duration = clampKlingDurationStr(modelName, input.durationSec);

  const body: Record<string, unknown> = {
    model_name: modelName,
    prompt: input.prompt,
    negative_prompt: input.negativePrompt || "",
    duration,
    aspect_ratio: input.aspectRatio,
  };
  if (input.qualityMode) {
    body.mode = input.qualityMode;
  }
  if (isKlingV3OrLater(modelName)) {
    if (input.audio) {
      body.audio = input.audio;
    }
    if (input.elementImages && input.elementImages.length > 0) {
      body.elements = input.elementImages.map((b64) => ({ image: b64 }));
    }
  }
  if (mode === "image2video" && input.imageBase64) {
    body.image = input.imageBase64;
    if (input.imageTailBase64) {
      body.image_tail = input.imageTailBase64;
    }
  }

  let res: Response;
  try {
    res = await fetcher(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    // Network timeout / disconnect after sending POST -> UNKNOWN state, NEVER auto-retry!
    throw new AmbiguousRemoteError(
      `提交可灵任务时网络中断或超时（${err instanceof Error ? err.message : String(err)}），为防重复扣费已停止自动重试，请确认后查单找回。`,
    );
  }

  const json = (await res.json().catch(() => ({}))) as {
    code?: number;
    message?: string;
    data?: { task_id?: string };
  };
  if (!res.ok || (json.code !== undefined && json.code !== 0)) {
    throw new Error(`可灵 API 提交失败 (HTTP ${res.status}): ${json.message || "未知错误"}`);
  }
  const taskId = json.data?.task_id;
  if (!taskId) {
    throw new AmbiguousRemoteError("可灵 API 未返回 task_id，状态未知，已禁止自动重发。");
  }
  return { taskId, mode };
}

/**
 * Strictly GET-only query for Kling task status — safe for polling AND manual UNKNOWN recovery.
 */
export async function queryKlingVideoTask(
  input: {
    baseUrl: string;
    accessKey: string;
    secretKey: string;
    taskId: string;
    mode?: KlingVideoMode;
  },
  fetcher: typeof fetch = fetch,
): Promise<KlingQueryResult> {
  const token = signKlingJwt(input.accessKey, input.secretKey);
  const mode = input.mode ?? "text2video";
  const endpoint = `${normalizeBaseUrl(input.baseUrl)}/v1/videos/${mode}/${encodeURIComponent(input.taskId)}`;

  const res = await fetcher(endpoint, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => ({}))) as {
    code?: number;
    message?: string;
    data?: {
      task_status?: string;
      task_status_msg?: string;
      task_result?: { videos?: Array<{ url?: string }> };
    };
  };
  if (!res.ok || (json.code !== undefined && json.code !== 0)) {
    throw new Error(`可灵查单失败 (HTTP ${res.status}): ${json.message || "未知错误"}`);
  }

  const rawStatus = json.data?.task_status ?? "processing";
  const status: KlingQueryResult["status"] =
    rawStatus === "succeed"
      ? "succeed"
      : rawStatus === "failed"
        ? "failed"
        : rawStatus === "submitted"
          ? "submitted"
          : "processing";

  return {
    taskId: input.taskId,
    status,
    videoUrl: json.data?.task_result?.videos?.[0]?.url ?? null,
    errorMessage: json.data?.task_status_msg ?? null,
  };
}

/**
 * Immediately downloads finished Kling MP4 into `<projectDir>/assets/<sha>.mp4`
 * (before remote temporary URLs expire) and verifies video stream with ffprobe when available.
 */
export async function downloadVerifiedKlingMp4(
  input: {
    videoUrl: string;
    projectDir: string;
    skipProbe?: boolean;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  return downloadVerifiedRemoteMp4(
    {
      url: input.videoUrl,
      projectDir: input.projectDir,
      httpErrorPrefix: "拉回可灵视频失败",
      invalidStreamMessage: "下载的可灵文件经 ffprobe 校验缺少有效视频流",
      skipProbe: input.skipProbe,
    },
    fetcher,
  );
}

export async function pollAndDownloadKlingVideo(
  input: {
    baseUrl: string;
    accessKey: string;
    secretKey: string;
    taskId: string;
    mode: KlingVideoMode;
    projectDir: string;
    pollIntervalMs: number;
    maxPollRounds: number;
    onProgress: (pct: number) => void;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  return pollAsyncVideoTask<string>({
    taskId: input.taskId,
    providerLabel: "可灵",
    pollIntervalMs: input.pollIntervalMs,
    maxPollRounds: input.maxPollRounds,
    onProgress: input.onProgress,
    query: async () => {
      const q = await queryKlingVideoTask(
        {
          baseUrl: input.baseUrl,
          accessKey: input.accessKey,
          secretKey: input.secretKey,
          taskId: input.taskId,
          mode: input.mode,
        },
        fetcher,
      );
      if (q.status === "succeed" && q.videoUrl) return { state: "succeeded", payload: q.videoUrl };
      if (q.status === "failed") {
        return { state: "failed", errorMessage: `可灵生成失败：${q.errorMessage || "请调整提示词后重试"}` };
      }
      return { state: "pending" };
    },
    download: (videoUrl) =>
      downloadVerifiedKlingMp4({ videoUrl, projectDir: input.projectDir }, fetcher),
  });
}
