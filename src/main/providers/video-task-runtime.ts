import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";

/**
 * Thrown whenever a billable remote submission or async poll enters an uncertain state
 * (network timeout, gateway 502 during poll, or download failure after remote completion).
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

/**
 * Verifies an in-memory MP4 buffer with `ffprobe` (on a private temp file BEFORE atomic promotion)
 * and stores it under `<projectDir>/assets/<sha16>.mp4`.
 *
 * - Never leaves corrupt/non-video `.mp4` files in `<projectDir>/assets/` on failure.
 * - Skips redundant disk writes and `ffprobe` spawns if an identical verified CAS file already exists.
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
    if (!input.skipProbe) {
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
          throw new Error(
            input.invalidStreamMessage ?? "下载的视频文件经 ffprobe 校验缺少有效视频流",
          );
        }
      }
    }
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
  },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  const res = await fetcher(input.url, {
    method: "GET",
    headers: input.headers,
    signal: AbortSignal.timeout(input.timeoutMs ?? 120_000),
  });
  if (!res.ok) {
    throw new Error(`${input.httpErrorPrefix ?? "拉回远端视频失败"} (HTTP ${res.status})`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  return saveAndVerifyMp4Bytes({
    bytes,
    projectDir: input.projectDir,
    minBytes: input.minBytes,
    emptyMessage: input.emptyMessage,
    invalidStreamMessage: input.invalidStreamMessage,
    skipProbe: input.skipProbe,
  });
}

export type AsyncVideoPollStep<TPayload> =
  | { state: "pending"; progressPct?: number }
  | { state: "failed"; errorMessage: string }
  | { state: "succeeded"; payload: TPayload };

/**
 * Unified anti-duplicate-charge async video poller.
 * Preserves `taskId` via `AmbiguousRemoteError` on query hiccups, download failures, or timeouts.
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
}): Promise<{ mediaPath: string; mediaSha256: string }> {
  const maxRounds = Math.max(1, input.maxPollRounds);
  for (let round = 0; round < maxRounds; round += 1) {
    let step: AsyncVideoPollStep<TPayload>;
    try {
      step = await input.query();
    } catch (err) {
      if (err instanceof AmbiguousRemoteError && err.remoteTaskId) throw err;
      const msg = err instanceof Error ? err.message : String(err);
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
      await new Promise((r) => setTimeout(r, input.pollIntervalMs));
    }
  }

  throw new AmbiguousRemoteError(
    input.timeoutMessage ??
      `等待${input.providerLabel}任务 ${input.taskId} 超时，远端可能仍在生成中。已严禁自动重发，请稍后点「查单找回」。`,
    input.taskId,
  );
}
