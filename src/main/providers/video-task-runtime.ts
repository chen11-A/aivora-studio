import { createHash, randomUUID } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";

/**
 * Thrown whenever a billable remote submission or async poll enters an uncertain state.
 * Marks the job as `unknown` with `remoteTaskId` preserved so it NEVER auto-retries POST.
 */
export class RemoteVideoTerminalError extends Error {}

export class AmbiguousRemoteError extends Error {
  constructor(
    message: string,
    readonly remoteTaskId: string | null = null,
  ) {
    super(message);
    this.name = "AmbiguousRemoteError";
  }
}

function isTransientPollOrGetError(err: unknown): boolean {
  if (err instanceof RemoteVideoTerminalError) return false;
  if (err instanceof AmbiguousRemoteError) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (/HTTP\s+(?:429|502|503|504)\b/i.test(msg)) return true;
  if (/HTTP\s+4\d\d\b/i.test(msg)) return false;
  return /ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_|fetch failed|socket hang up|network|网关|502|503|504|429/i.test(
    msg,
  );
}

function parseRetryAfterMs(headerVal: string | null, attempt: number, baseDelayMs: number): number {
  if (headerVal) {
    const secs = Number(headerVal.trim());
    if (Number.isFinite(secs) && secs > 0) {
      return Math.min(15_000, Math.round(secs * 1000));
    }
  }
  return Math.min(8_000, baseDelayMs * 2 ** attempt);
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) throw new Error("操作已取消");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("操作已取消"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Performs an idempotent read-only `GET` with up to `maxRetries` (default 3) exponential backoff
 * retries on `429` (`Retry-After`), `502`, `503`, `504`, or transient socket resets.
 * STRICT RED LINE: NEVER call this helper for billable `POST` requests!
 */
export async function fetchIdempotentGetWithBackoff(
  url: string,
  init: Omit<RequestInit, "method"> & { timeoutMs?: number },
  fetcher: typeof fetch = fetch,
  opts?: { maxRetries?: number; baseDelayMs?: number; externalSignal?: AbortSignal },
): Promise<Response> {
  const maxRetries = Math.max(0, opts?.maxRetries ?? 3);
  const baseDelayMs = Math.max(20, opts?.baseDelayMs ?? 300);
  const timeoutMs = init.timeoutMs ?? 120_000;

  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (opts?.externalSignal?.aborted) {
      throw new Error("下载等待已取消");
    }
    try {
      const timeoutSig = AbortSignal.timeout(timeoutMs);
      const signal = opts?.externalSignal
        ? AbortSignal.any([opts.externalSignal, timeoutSig])
        : timeoutSig;
      const res = await fetcher(url, {
        ...init,
        method: "GET",
        signal,
      });
      if (
        (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) &&
        attempt < maxRetries
      ) {
        const waitMs = parseRetryAfterMs(res.headers.get("retry-after"), attempt, baseDelayMs);
        await sleepAbortable(waitMs, opts?.externalSignal);
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (opts?.externalSignal?.aborted || attempt >= maxRetries || !isTransientPollOrGetError(err)) {
        throw err;
      }
      await sleepAbortable(Math.min(8_000, baseDelayMs * 2 ** attempt), opts?.externalSignal);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("GET 请求重试耗尽");
}

async function verifyTempMp4WithFfprobe(
  tmpPath: string,
  skipProbe?: boolean,
  invalidStreamMessage?: string,
): Promise<void> {
  if (skipProbe) return;
  const ff = await probeFfmpegStatus();
  if (ff.available && ff.ffprobePath) {
    const { stdout } = await runMediaBinary(ff.ffprobePath, [
      "-v",
      "error",
      "-show_streams",
      "-of",
      "json",
      tmpPath,
    ]);
    const parsed = JSON.parse(stdout) as { streams?: Array<{ codec_type?: string }> };
    if (!parsed.streams?.some((s) => s.codec_type === "video")) {
      throw new Error(invalidStreamMessage ?? "下载的视频文件经 ffprobe 校验缺少有效视频流");
    }
  }
}

/**
 * Verifies an in-memory MP4 buffer with `ffprobe` (on a private temp file BEFORE atomic promotion)
 * and stores it under `<projectDir>/assets/<sha16>.mp4`.
 */
export async function saveAndVerifyMp4Bytes(input: {
  bytes: Buffer;
  projectDir: string;
  minBytes?: number;
  emptyMessage?: string;
  invalidStreamMessage?: string;
  skipProbe?: boolean;
}): Promise<{ mediaPath: string; mediaSha256: string }> {
  const minBytes = input.minBytes ?? 128;
  if (input.bytes.length < minBytes) {
    throw new Error(input.emptyMessage ?? "下载的视频文件过小，疑似损坏");
  }

  const sha = createHash("sha256").update(input.bytes).digest("hex");
  const assetsDir = path.join(input.projectDir, "assets");
  mkdirSync(assetsDir, { recursive: true });
  const fileName = `${sha.slice(0, 16)}.mp4`;
  const target = path.join(assetsDir, fileName);

  if (existsSync(target)) {
    try {
      if (statSync(target).size >= minBytes) {
        return { mediaPath: `assets/${fileName}`, mediaSha256: sha };
      }
    } catch {
      // Fall through to fresh temp write + verification
    }
  }

  const tmpPath = path.join(assetsDir, `.vid_${randomUUID().slice(0, 8)}_${fileName}`);
  try {
    writeFileSync(tmpPath, input.bytes);
    await verifyTempMp4WithFfprobe(tmpPath, input.skipProbe, input.invalidStreamMessage);
    renameSync(tmpPath, target);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup error
    }
    throw err;
  }

  return { mediaPath: `assets/${fileName}`, mediaSha256: sha };
}

/**
 * Streams remote MP4 via idempotent `GET` (with 3x backoff on 429/502/503/transient resets)
 * directly to a private temp file on disk while incrementally computing SHA-256,
 * verifies stream integrity via `ffprobe`, and atomically promotes to `<projectDir>/assets/<sha16>.mp4`.
 */
export async function downloadVerifiedRemoteMp4(
  input: {
    url: string;
    projectDir: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
    minBytes?: number;
    httpErrorPrefix?: string;
    emptyMessage?: string;
    invalidStreamMessage?: string;
    skipProbe?: boolean;
    maxGetRetries?: number;
    retryBaseDelayMs?: number;
    signal?: AbortSignal;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  const minBytes = input.minBytes ?? 128;
  const maxRetries = Math.max(0, input.maxGetRetries ?? 3);
  const baseDelayMs = Math.max(20, input.retryBaseDelayMs ?? 300);

  let lastStreamErr: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const res = await fetchIdempotentGetWithBackoff(
      input.url,
      { headers: input.headers, timeoutMs: input.timeoutMs ?? 120_000 },
      fetcher,
      { maxRetries, baseDelayMs, externalSignal: input.signal },
    );
    if (!res.ok) {
      throw new Error(`${input.httpErrorPrefix ?? "拉回远端视频失败"} (HTTP ${res.status})`);
    }

    // Fallback to arrayBuffer ONLY if mock fetch response omits `res.body` web stream
    if (!res.body) {
      const bytes = Buffer.from(await res.arrayBuffer());
      return saveAndVerifyMp4Bytes({
        bytes,
        projectDir: input.projectDir,
        minBytes,
        emptyMessage: input.emptyMessage,
        invalidStreamMessage: input.invalidStreamMessage,
        skipProbe: input.skipProbe,
      });
    }

    const assetsDir = path.join(input.projectDir, "assets");
    mkdirSync(assetsDir, { recursive: true });
    const tmpPath = path.join(assetsDir, `.stream_${randomUUID().slice(0, 10)}.mp4`);
    const hash = createHash("sha256");
    let byteCount = 0;

    try {
      const nodeReadable = Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream);
      nodeReadable.on("data", (chunk: Buffer | Uint8Array) => {
        byteCount += chunk.byteLength;
        hash.update(chunk);
      });
      await pipeline(nodeReadable, createWriteStream(tmpPath), {
        ...(input.signal ? { signal: input.signal } : {}),
      });

      if (byteCount < minBytes) {
        throw new Error(input.emptyMessage ?? "下载的视频文件过小，疑似损坏");
      }
      await verifyTempMp4WithFfprobe(tmpPath, input.skipProbe, input.invalidStreamMessage);
      const sha = hash.digest("hex");
      const fileName = `${sha.slice(0, 16)}.mp4`;
      const target = path.join(assetsDir, fileName);
      if (existsSync(target) && statSync(target).size >= minBytes) {
        rmSync(tmpPath, { force: true });
      } else {
        renameSync(tmpPath, target);
      }
      return { mediaPath: `assets/${fileName}`, mediaSha256: sha };
    } catch (err) {
      try {
        if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
      } catch {
        // ignore temp cleanup failure
      }
      lastStreamErr = err;
      if (input.signal?.aborted || attempt >= maxRetries || !isTransientPollOrGetError(err)) {
        throw err;
      }
      await sleepAbortable(Math.min(8_000, baseDelayMs * 2 ** attempt), input.signal);
    }
  }
  throw lastStreamErr instanceof Error ? lastStreamErr : new Error("流式拉取远端视频失败");
}

export type AsyncVideoPollStep<TPayload> =
  | { state: "pending"; progressPct?: number }
  | { state: "failed"; errorMessage: string }
  | { state: "succeeded"; payload: TPayload };

/**
 * Unified anti-duplicate-charge async video poller.
 * - Retries transient `GET` status query hiccups (`429/502/503/504` / socket reset) up to 3x with exponential backoff
 *   before falling back to `AmbiguousRemoteError(taskId)` (`unknown`), NEVER re-issuing `POST`.
 */
export async function pollAsyncVideoTask<TPayload>(input: {
  taskId: string;
  providerLabel: string;
  pollIntervalMs: number;
  maxPollRounds: number;
  onProgress?: (pct: number) => void;
  query: () => Promise<AsyncVideoPollStep<TPayload>>;
  download: (payload: TPayload) => Promise<{ mediaPath: string; mediaSha256: string }>;
  timeoutMessage?: string;
  maxQueryRetries?: number;
  retryBaseDelayMs?: number;
  signal?: AbortSignal;
}): Promise<{ mediaPath: string; mediaSha256: string }> {
  const maxRounds = Math.max(1, input.maxPollRounds);
  const maxQueryRetries = Math.max(0, input.maxQueryRetries ?? 3);
  const retryBaseMs = Math.max(20, input.retryBaseDelayMs ?? Math.min(400, Math.max(20, input.pollIntervalMs)));

  for (let round = 0; round < maxRounds; round += 1) {
    if (input.signal?.aborted) {
      throw new AmbiguousRemoteError(
        `已停止本地轮询等待${input.providerLabel}任务 ${input.taskId}，远端任务仍保留可随时查单找回。`,
        input.taskId,
      );
    }

    let step: AsyncVideoPollStep<TPayload> | null = null;
    let queryErr: unknown = null;
    for (let attempt = 0; attempt <= maxQueryRetries; attempt += 1) {
      try {
        step = await input.query();
        queryErr = null;
        break;
      } catch (err) {
        queryErr = err;
        if (
          input.signal?.aborted ||
          attempt >= maxQueryRetries ||
          !isTransientPollOrGetError(err)
        ) {
          break;
        }
        await sleepAbortable(Math.min(6_000, retryBaseMs * 2 ** attempt), input.signal);
      }
    }

    if (!step) {
      if (queryErr instanceof AmbiguousRemoteError && queryErr.remoteTaskId) throw queryErr;
      const msg = queryErr instanceof Error ? queryErr.message : String(queryErr);
      throw new AmbiguousRemoteError(
        `查询${input.providerLabel}任务 ${input.taskId} 时异常（${msg}），已保留任务号，请稍后手动查单找回，切勿重发。`,
        input.taskId,
      );
    }

    if (step.state === "failed") {
      throw new RemoteVideoTerminalError(step.errorMessage);
    }

    if (step.state === "succeeded") {
      input.onProgress?.(92);
      try {
        return await input.download(step.payload);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new AmbiguousRemoteError(
          `${input.providerLabel}远端视频已生成成功，但拉回本地失败（${msg}），已保留任务号 ${input.taskId}，请点击「查单找回」重新下载，切勿重新付费生成。`,
          input.taskId,
        );
      }
    }

    const defaultPct = Math.min(88, 30 + Math.round(((round + 1) / maxRounds) * 55));
    input.onProgress?.(step.progressPct ?? defaultPct);

    if (round + 1 < maxRounds) {
      await sleepAbortable(input.pollIntervalMs, input.signal);
    }
  }

  throw new AmbiguousRemoteError(
    input.timeoutMessage ??
      `等待${input.providerLabel}任务 ${input.taskId} 超时，远端可能仍在生成中。已严禁自动重发，请稍后点「查单找回」。`,
    input.taskId,
  );
}
