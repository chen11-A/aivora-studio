import { RemoteRequestRejectedError } from "./remote-rejection";
import { signKlingJwt } from "./kling-adapter";
import { AmbiguousRemoteError } from "./video-task-runtime";

export type KlingLipSyncQueryResult = {
  taskId: string;
  status: "submitted" | "processing" | "succeed" | "failed";
  videoUrl: string | null;
  errorMessage: string | null;
};

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Official Kling Lip-Sync API (`POST /v1/videos/lip-sync`).
 * Contract: NEVER auto-retry billed POSTs; network errors or HTTP >= 500 throw `AmbiguousRemoteError`.
 */
export async function submitKlingLipSyncTask(
  input: {
    baseUrl: string;
    accessKey: string;
    secretKey: string;
    videoBase64: string;
    audioBase64: string;
    audioMime: string;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ taskId: string }> {
  const token = signKlingJwt(input.accessKey, input.secretKey);
  const endpoint = `${normalizeBaseUrl(input.baseUrl)}/v1/videos/lip-sync`;
  const audioFormat = input.audioMime.includes("wav") ? "wav" : "mp3";

  let res: Response;
  try {
    res = await fetcher(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        input: {
          mode: "audio2video",
          video_base64: input.videoBase64,
          audio_type: "file",
          audio_file: input.audioBase64,
          audio_format: audioFormat,
        },
      }),
      signal: AbortSignal.timeout(45_000),
    });
  } catch (err) {
    throw new AmbiguousRemoteError(
      `提交可灵官方对口型任务时网络异常（${err instanceof Error ? err.message : String(err)}），为防重复扣费已停止重试，请核对后查单。`,
    );
  }

  if (res.status >= 500) {
    throw new AmbiguousRemoteError(`可灵官方对口型服务端返回 HTTP ${res.status}，任务状态未知。`);
  }
  const json = (await res.json().catch(() => ({}))) as {
    code?: number;
    message?: string;
    data?: { task_id?: string };
  };
  if ((!res.ok || (json.code !== undefined && json.code !== 0)) && json.data?.task_id) {
    throw new AmbiguousRemoteError("对口型响应同时包含任务号和错误，请先查单。", json.data.task_id);
  }
  if (!res.ok || (json.code !== undefined && json.code !== 0)) {
    const Rejection = [400, 401, 403, 404, 413, 415, 422, 429].includes(res.status) && !json.data?.task_id
      ? RemoteRequestRejectedError : AmbiguousRemoteError;
    throw new Rejection(`可灵官方对口型提交失败 (HTTP ${res.status}): ${json.message || "未知错误"}`);
  }
  const taskId = json.data?.task_id;
  if (!taskId) {
    throw new AmbiguousRemoteError("可灵官方对口型响应缺少 task_id，为防重复扣费已标记为状态未知。");
  }
  return { taskId };
}

/** Strictly GET-only status lookup for Kling official Lip-Sync tasks. */
export async function queryKlingLipSyncTask(
  input: { baseUrl: string; accessKey: string; secretKey: string; taskId: string },
  fetcher: typeof fetch = fetch,
): Promise<KlingLipSyncQueryResult> {
  const token = signKlingJwt(input.accessKey, input.secretKey);
  const endpoint = `${normalizeBaseUrl(input.baseUrl)}/v1/videos/lip-sync/${encodeURIComponent(input.taskId)}`;
  const res = await fetcher(endpoint, {
    method: "GET",
    redirect: "error",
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
    throw new Error(`可灵对口型查单失败 (HTTP ${res.status}): ${json.message || "未知错误"}`);
  }
  const raw = json.data?.task_status ?? "processing";
  const status: KlingLipSyncQueryResult["status"] =
    raw === "succeed" ? "succeed" : raw === "failed" ? "failed" : raw === "submitted" ? "submitted" : "processing";
  return {
    taskId: input.taskId,
    status,
    videoUrl: json.data?.task_result?.videos?.[0]?.url ?? null,
    errorMessage: json.data?.task_status_msg ?? null,
  };
}

export async function runKlingLipSync(
  input: {
    baseUrl: string;
    accessKey: string;
    secretKey: string;
    videoBase64: string;
    audioBase64: string;
    audioMime: string;
    onReceipt?: (id: string) => void;
    pollIntervalMs?: number;
    maxPollRounds?: number;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ videoBytes: Buffer; remoteTaskId: string }> {
  let taskId: string;
  try {
    ({ taskId } = await submitKlingLipSyncTask(input, fetcher));
  } catch (error) {
    if (error instanceof AmbiguousRemoteError && error.remoteTaskId) input.onReceipt?.(error.remoteTaskId);
    throw error;
  }
  input.onReceipt?.(taskId);
  const pollIntervalMs = input.pollIntervalMs ?? 3000;
  const maxRounds = input.maxPollRounds ?? 80;

  for (let round = 0; round < maxRounds; round += 1) {
    const q = await queryKlingLipSyncTask(
      { baseUrl: input.baseUrl, accessKey: input.accessKey, secretKey: input.secretKey, taskId },
      fetcher,
    );
    if (q.status === "succeed" && q.videoUrl) {
      if (new URL(q.videoUrl).protocol !== "https:") throw new AmbiguousRemoteError("对口型下载地址必须为 HTTPS。", taskId);
      const dl = await fetcher(q.videoUrl, { redirect: "error", signal: AbortSignal.timeout(90_000) });
      if (!dl.ok) {
        throw new AmbiguousRemoteError(`可灵对口型已生成但拉回成片失败（HTTP ${dl.status}），任务号：${taskId}`, taskId);
      }
      return { videoBytes: Buffer.from(await dl.arrayBuffer()), remoteTaskId: taskId };
    }
    if (q.status === "failed") {
      throw new Error(`可灵官方对口型失败：${q.errorMessage || "请检查画面清晰正脸与音频时长后重试"}`);
    }
    if (round + 1 < maxRounds && pollIntervalMs > 0) await sleep(pollIntervalMs);
  }
  throw new AmbiguousRemoteError(`可灵官方对口型任务（${taskId}）等待超时，请稍后在控制台查单取回。`, taskId);
}
