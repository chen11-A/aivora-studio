import { isXaiApiBase, supportsXaiModel, xaiMediaProblem } from "../../shared/xai-api";
import { loadLockedReferenceImage } from "../jobs/dispatch-media-loader";
import type {
  dispatchGenerationJob, DispatchedJobOutcome, RecoveredVideoQuery, ResolvedCredentials,
} from "../jobs/job-dispatcher";
import type { LockedProviderSnapshot } from "../jobs/job-persistence";
import { saveContentAddressedBytes } from "../storage/cas-file";
import { detectRasterImageMime } from "./model-registry";
import { AmbiguousRemoteError, downloadVerifiedRemoteMp4, pollAsyncVideoTask } from "./video-task-runtime";
import { xaiGet, xaiPost, xaiReceipt, type XaiReceipt, XaiStatusDeferred } from "./xai-http";

export { listXaiModels, runXaiText } from "./xai-http";

type Context = Parameters<typeof dispatchGenerationJob>[0];
type VideoState = {
  usage?: { cost_in_usd_ticks?: unknown };
  status?: string;
  video?: { url?: string; respect_moderation?: boolean };
};

function authFor(snapshot: LockedProviderSnapshot, creds: ResolvedCredentials) {
  if (snapshot.source !== "provider" || snapshot.protocol !== "xai-official" ||
      !isXaiApiBase(snapshot.baseUrl) || !isXaiApiBase(creds.trustedBaseUrl))
    throw new Error("xAI API 连接与已确认的独立密钥服务不一致，请重新确认。");
  return { baseUrl: creds.trustedBaseUrl, apiKey: creds.apiKey };
}

function validTaskId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value);
}

function verifiedUrl(raw?: string | null): string {
  const error = new Error("xAI 回片地址不在已确认的媒体域名内，请在原订单核对。");
  if (!raw) throw error;
  let url: URL;
  try { url = new URL(raw); } catch { throw error; }
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !["vidgen.x.ai", "vidgen.grok.com"].includes(url.hostname)) throw error;
  return url.href;
}

/** Only a valid task ID can be polled. Missing/expired media cannot prove that billing was cancelled. */
export async function queryXaiVideo(
  snapshot: LockedProviderSnapshot, creds: ResolvedCredentials, taskId: string, fetcher: typeof fetch,
  polling = false,
): Promise<RecoveredVideoQuery> {
  if (!validTaskId(taskId) || !supportsXaiModel("video", snapshot.modelId))
    throw new Error("xAI 原任务号或模型无效，请核对原订单。");
  let body: VideoState;
  try {
    body = await xaiGet<VideoState>(authFor(snapshot, creds), { sourceId: snapshot.sourceId, taskId }, fetcher);
  } catch (error) {
    if (!(error instanceof XaiStatusDeferred)) throw error;
    // Only the existing bounded poll loop may keep waiting. Manual recovery
    // makes at most one GET, without starting a second background poller.
    const wait = polling && error.retryMs !== undefined && error.retryMs <= 60_000;
    return { status: wait ? "pending" : "missing_media", downloadUrl: null, downloadAuth: "none",
      rawStatusLabel: "deferred", errorMessage: error.message };
  }
  const status = body?.status;
  if (status === "done" && body.video?.url && body.video.respect_moderation !== false) {
    return { status: "succeed", downloadUrl: verifiedUrl(body.video.url),
      downloadAuth: "xai", receipt: xaiReceipt(body), errorMessage: null, rawStatusLabel: "done" };
  }
  if (status === "pending" || status === "processing" || status === "in_progress" || status === "queued")
    return { status: "pending", downloadUrl: null, downloadAuth: "none", errorMessage: null, rawStatusLabel: status };
  return { status: "missing_media", downloadUrl: null, downloadAuth: "none", rawStatusLabel: "unresolved",
    errorMessage: "xAI 回片失败、过期或状态不明，费用待核" };
}

export function downloadXaiVideo(url: string, projectDir: string, fetcher: typeof fetch) {
  return downloadVerifiedRemoteMp4(
    { url: verifiedUrl(url), projectDir, httpErrorPrefix: "xAI 回片下载失败" },
    (target, init) => fetcher(target, { ...init, headers: {}, credentials: "omit", redirect: "error" })
      .catch(() => { throw new Error("xAI 回片下载中断，请保留原任务号。"); }),
  );
}

export async function dispatchXaiMedia(ctx: Context): Promise<DispatchedJobOutcome> {
  const { plan, projectDir, snapshot, creds, fetcher, onUpdateJob } = ctx;
  const auth = authFor(snapshot, creds);
  const input = plan.lockedInput;
  if (snapshot.modelId !== plan.modelId || plan.protocol !== snapshot.protocol ||
      (plan.assetId && (plan.kind !== "image" || input.referenceMediaPath)) ||
      (plan.targetRole && plan.targetRole !== "first_frame"))
    throw new Error("xAI 目标与已确认任务不符，请重新预览。");
  const problem = xaiMediaProblem(plan.kind, snapshot.modelId, input);
  if (problem) throw new Error(problem);
  const ref = await loadLockedReferenceImage(projectDir, input);
  const url = ref ? "data:" + ref.mime + ";base64," + ref.base64 : null;
  const base = { model: snapshot.modelId, prompt: input.finalPrompt };

  if (plan.kind === "image") {
    const result = await xaiPost<{
      usage?: { cost_in_usd_ticks?: unknown };
      data?: Array<{ b64_json?: unknown; respect_moderation?: boolean }>;
    }>(auth, url ? "images/edits" : "images/generations", {
      ...base, n: 1, response_format: "b64_json", resolution: "1k",
      ...(base.model === "grok-imagine-image-2.0" ? { quality: "low" } : {}),
      ...(url ? { image: { type: "image_url", url } } : { aspect_ratio: input.aspectRatio }),
    }, fetcher);
    const item = result?.data?.[0];
    if (result?.data?.length !== 1 || item?.respect_moderation === false ||
        typeof item?.b64_json !== "string" || item.b64_json.length > 48 * 1024 * 1024)
      throw new AmbiguousRemoteError("xAI 未返回可确认的单张图像，请先核账。");
    const bytes = Buffer.from(item.b64_json, "base64");
    const raster = detectRasterImageMime(bytes);
    if (!raster || bytes.length < 128) throw new AmbiguousRemoteError("xAI 图像损坏，请先核账。");
    const media = saveContentAddressedBytes(projectDir, bytes, raster.ext);
    const message = "xAI 图像已保存为候选，未自动采用。";
    const receipt = xaiReceipt(result);
    return plan.assetId ? { target: "asset-portrait", media, message, receipt }
      : { target: "shot-take", kind: "image", media, message, receipt };
  }

  // The image-to-video API ignores aspect_ratio. Check the actual outbound bytes before dispatch.
  if (ref) {
    const { nativeImage } = await import("electron");
    const size = nativeImage.createFromBuffer(Buffer.from(ref.base64, "base64")).getSize();
    const aspect = input.aspectRatio === "16:9" ? 16 / 9 : 9 / 16;
    if (!size.width || !size.height || Math.abs(size.width / size.height / aspect - 1) > 0.01)
      throw new Error("xAI 视频沿用首帧宽高比。请换用与项目画幅匹配的可读首帧。");
  }

  const result = await xaiPost<{ request_id?: unknown }>(auth, "videos/generations", {
    ...base, duration: Math.ceil(input.durationSec), generate_audio: input.nativeAudioEnabled ?? true,
    resolution: input.qualityTier === "draft" ? "480p" : "720p",
    ...(url ? { image: { url } } : { aspect_ratio: input.aspectRatio }),
  }, fetcher);
  const taskId = result?.request_id;
  if (!validTaskId(taskId)) throw new AmbiguousRemoteError("xAI 未返回有效受理号，请先查账，禁止重发。");
  try {
    onUpdateJob({ remoteTaskId: taskId, progress: 30 });
    let receipt: XaiReceipt | undefined;
    const media = await pollAsyncVideoTask<string>({
      taskId, providerLabel: "xAI API", pollIntervalMs: ctx.pollIntervalMs, maxPollRounds: ctx.maxPollRounds,
      onProgress: progress => onUpdateJob({ progress }),
      query: async () => {
        const state = await queryXaiVideo(snapshot, creds, taskId, fetcher, true);
        receipt = state.receipt;
        if (state.status === "succeed" && state.downloadUrl)
          return { state: "succeeded", payload: state.downloadUrl };
        if (state.status !== "pending") throw new AmbiguousRemoteError(state.errorMessage ?? "xAI 账单待核", taskId);
        return { state: "pending" };
      },
      download: videoUrl => downloadXaiVideo(videoUrl, projectDir, fetcher),
    });
    return { target: "shot-take", kind: "video", media, receipt, message: "xAI 视频已保存为候选，未自动采用。" };
  } catch (error) {
    if (error instanceof AmbiguousRemoteError && error.remoteTaskId === taskId) throw error;
    throw new AmbiguousRemoteError("xAI 已受理，保存或下载未完成。请只查询原订单。", taskId);
  }
}
