import { z } from "zod";
import { canonicalJson } from "../core/json";
import {
  capabilityReason,
  digest,
  fundingReason,
  requestId,
  sameScope,
  sameTarget,
  type Approval,
  type CreditEvidence,
  type ModelCapability,
  type PreparedRequest,
  type ProviderScope,
  type Target,
} from "./contracts";
import { bounded, transportOnce, type NetworkDependencies } from "./http";
import type { DispatchLedger, VideoReceipt } from "./ledger";
import type { OmniJobResult, VideoCandidate } from "./omni";
import { isMp4, type OmniReference } from "./omni-input";

export type SeedanceMode = "text" | "first-frame" | "first-last" | "references";
export type SeedanceResolution = "480p" | "720p" | "1080p";

export interface SeedanceVideoInput {
  readonly mode: SeedanceMode;
  readonly prompt: string;
  readonly durationSeconds: number;
  readonly resolution: SeedanceResolution;
  readonly aspectRatio: "16:9" | "9:16";
  readonly references: readonly OmniReference[];
  readonly generateAudio?: boolean;
}

export interface SeedanceExecutionDependencies extends NetworkDependencies {
  readonly ledger: DispatchLedger;
  readonly currentCapability: (task: "video") => ModelCapability | null;
  readonly currentTarget: (targetId: string) => Target | null;
  readonly approval: Approval | null;
  readonly verifyCreditOnly?: (request: PreparedRequest) => CreditEvidence | null;
  readonly resolveCredential: (scope: ProviderScope) => string | null;
  readonly baseUrl?: string;
  readonly now?: () => number;
  readonly persistCandidate?: (value: { requestId: string; responseId: string; candidate: VideoCandidate }) => Promise<"stale" | void>;
}

const DEFAULT_ARK_BASE = "https://ark.cn-beijing.volces.com/api/v3";
const MAX_INLINE_BYTES = 16 * 1024 * 1024;
const MAX_VIDEO_BYTES = 128 * 1024 * 1024;
const TASK_ID_RE = /^[a-zA-Z0-9_-]{3,128}$/;

const contentItemSchema = z.union([
  z.object({ type: z.literal("text"), text: z.string().min(1) }).strict(),
  z.object({
    type: z.literal("image_url"),
    image_url: z.object({ url: z.string().startsWith("data:image/") }).strict(),
    role: z.enum(["first_frame", "last_frame", "reference_image"]),
  }).strict(),
]);

const seedanceWireSchema = z.object({
  model: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  content: z.array(contentItemSchema).min(1),
  resolution: z.enum(["480p", "720p", "1080p"]),
  ratio: z.enum(["16:9", "9:16"]),
  duration: z.number().int().min(3).max(12),
  generate_audio: z.boolean().optional(),
  watermark: z.literal(false),
}).strict();

const createTaskResponseSchema = z.object({
  id: z.string().regex(TASK_ID_RE),
});

const getTaskResponseSchema = z.object({
  id: z.string().regex(TASK_ID_RE),
  model: z.string().min(1).optional(),
  status: z.enum(["queued", "running", "succeeded", "failed", "cancelled", "expired"]),
  content: z.object({
    video_url: z.string().url().optional(),
  }).optional(),
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
  }).optional(),
});

type SeedanceWire = z.infer<typeof seedanceWireSchema>;

function isPngOrJpeg(bytes: Uint8Array, mimeType: string): boolean {
  const b = Buffer.from(bytes);
  return mimeType === "image/png"
    ? b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : mimeType === "image/jpeg" && b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9;
}

/**
 * Prepares an immutable Volcengine Ark Seedance async task creation payload (`POST /api/v3/contents/generations/tasks`).
 */
export function prepareSeedanceVideoRequest(
  capability: ModelCapability,
  target: Target,
  attemptId: string,
  input: SeedanceVideoInput,
  now = Date.now(),
): PreparedRequest {
  const { scope } = capability;
  const reason = capabilityReason(capability, scope, "video", now);
  if (reason) throw new Error(reason);
  if (scope.provider !== "volcengine" || scope.apiVersion !== "v3" || !capability.seedance) {
    throw new Error("Seedance 适配器仅支持已验证的火山方舟 v3 视频路由。");
  }
  if (![target.projectId, target.targetId, target.revision, attemptId, input.prompt].every((v) => typeof v === "string" && v.trim())) {
    throw new Error("Seedance 请求缺少目标修订、尝试标识或提示词。");
  }
  if (!capability.seedance.modes.includes(input.mode) || !capability.seedance.resolutions.includes(input.resolution)) {
    throw new Error("当前 Seedance 模型未验证所请求的视频模式或分辨率。");
  }
  if (!Number.isInteger(input.durationSeconds) || input.durationSeconds < 3 || input.durationSeconds > capability.seedance.maxDurationSec) {
    throw new Error(`Seedance 视频时长须为 3–${capability.seedance.maxDurationSec} 秒整数。`);
  }
  if (input.references.some((r) => r.mimeType === "video/mp4")) {
    throw new Error("Seedance 云端接口当前仅接收静态首尾帧或多张参考图，视频控制请走本地 ComfyUI。");
  }

  const count = input.references.length;
  const validMode = input.mode === "text" ? count === 0
    : input.mode === "first-frame" ? count === 1
      : input.mode === "first-last" ? count === 2
        : count >= 1 && count <= 4;
  if (!validMode) {
    throw new Error("Seedance 参考图数量与生成模式（文生/首帧/首尾帧/多参考）不匹配。");
  }

  let totalInline = 0;
  const imageItems = input.references.map((ref, idx) => {
    const bytes = Buffer.from(ref.bytes);
    totalInline += bytes.length;
    if (!bytes.length || totalInline > MAX_INLINE_BYTES || digest(bytes) !== ref.sha256 || !isPngOrJpeg(bytes, ref.mimeType)) {
      throw new Error("Seedance 参考图字节摘要、格式或大小校验未通过。");
    }
    const role: "first_frame" | "last_frame" | "reference_image" =
      input.mode === "first-frame" ? "first_frame"
        : input.mode === "first-last" ? (idx === 0 ? "first_frame" : "last_frame")
          : "reference_image";
    return {
      type: "image_url" as const,
      image_url: { url: `data:${ref.mimeType};base64,${bytes.toString("base64")}` },
      role,
    };
  });

  const body = canonicalJson({
    model: scope.model,
    content: [
      { type: "text", text: input.prompt.trim() },
      ...imageItems,
    ],
    resolution: input.resolution,
    ratio: input.aspectRatio,
    duration: input.durationSeconds,
    ...(input.generateAudio !== undefined ? { generate_audio: input.generateAudio } : {}),
    watermark: false,
  });

  const req = {
    task: "video" as const,
    scope: Object.freeze({ ...scope }),
    target: Object.freeze({ ...target }),
    attemptId,
    body,
  };
  return Object.freeze({ ...req, id: requestId(req) });
}

function parsePreparedSeedance(request: PreparedRequest): SeedanceWire {
  const { id, ...payload } = request;
  if (request.task !== "video" || requestId(payload) !== id || request.scope.provider !== "volcengine" || request.scope.apiVersion !== "v3") {
    throw new Error("Seedance 请求内容或账户范围已被篡改，需重新授权。");
  }
  const parsed = seedanceWireSchema.safeParse(JSON.parse(request.body));
  if (!parsed.success || parsed.data.model !== request.scope.model) {
    throw new Error("Seedance 请求载荷不符合正式 v3 协议。");
  }
  return parsed.data;
}

function recoverSeedance(
  value: PreparedRequest | string,
  deps: SeedanceExecutionDependencies,
): { request: PreparedRequest; expected: { duration: number; resolution: SeedanceResolution } } {
  if (typeof value !== "string") {
    const req = Object.freeze({ ...value, scope: Object.freeze({ ...value.scope }), target: Object.freeze({ ...value.target }) });
    const wire = parsePreparedSeedance(req);
    return { request: req, expected: { duration: wire.duration, resolution: wire.resolution } };
  }
  const receipt = deps.ledger.video(value);
  if (!receipt) throw new Error("账本中不存在对应的 Seedance 视频请求。");
  const scope = JSON.parse(receipt.scope_json) as ProviderScope;
  const target = JSON.parse(receipt.target_json) as Target;
  const expected = z.object({
    duration: z.string().regex(/^\d+s$/),
    resolution: z.enum(["480p", "720p", "1080p"]),
  }).safeParse(JSON.parse(receipt.expected_json));
  if (!expected.success || scope.provider !== "volcengine" || scope.apiVersion !== "v3") {
    throw new Error("持久化 Seedance 视频回执格式无效。");
  }
  return {
    request: { id: value, scope, target, task: "video", attemptId: "", body: "" },
    expected: { duration: Number.parseInt(expected.data.duration, 10), resolution: expected.data.resolution },
  };
}

function checkCurrentScope(request: PreparedRequest, deps: SeedanceExecutionDependencies, requireVerified: boolean): ModelCapability {
  const cap = deps.currentCapability("video");
  if (!cap || !sameScope(cap.scope, request.scope) || (requireVerified && capabilityReason(cap, request.scope, "video", (deps.now ?? Date.now)()))) {
    throw new Error("当前 Seedance 模型或账户凭据已改变，拒绝跨账号派发或查单。");
  }
  return cap;
}

function scopedReceipt(request: PreparedRequest, deps: SeedanceExecutionDependencies): VideoReceipt {
  const receipt = deps.ledger.video(request.id);
  if (!receipt || receipt.scope_json !== canonicalJson(request.scope) || receipt.target_json !== canonicalJson(request.target)) {
    throw new Error("缺少绑定当前请求的 Seedance 账本回执。");
  }
  return receipt;
}

function authHeaders(request: PreparedRequest, deps: SeedanceExecutionDependencies): Record<string, string> {
  const secret = deps.resolveCredential(request.scope);
  if (!secret?.trim()) throw new Error("当前火山方舟账户缺少可用 API 密钥。");
  return { Authorization: `Bearer ${secret.trim()}`, "Content-Type": "application/json" };
}

function arkBase(deps: SeedanceExecutionDependencies): string {
  return (deps.baseUrl ?? DEFAULT_ARK_BASE).replace(/\/+$/, "");
}

/**
 * Reserves grant ceiling in `DispatchLedger` with Seedance-compatible `response_format` metadata
 * and submits a single async task creation request (`POST /contents/generations/tasks`).
 */
export async function submitSeedanceVideo(
  request: PreparedRequest,
  deps: SeedanceExecutionDependencies,
): Promise<OmniJobResult> {
  request = Object.freeze({ ...request, scope: Object.freeze({ ...request.scope }), target: Object.freeze({ ...request.target }) });
  const wire = parsePreparedSeedance(request);
  const cap = checkCurrentScope(request, deps, true);
  const imgs = wire.content.filter((c) => c.type === "image_url");
  const mode: SeedanceMode = imgs.length === 0 ? "text"
    : imgs.some((i) => i.role === "last_frame") ? "first-last"
      : imgs.some((i) => i.role === "first_frame") ? "first-frame"
        : "references";
  if (!cap.seedance?.modes.includes(mode) || !cap.seedance.resolutions.includes(wire.resolution)) {
    throw new Error("已授权的 Seedance 生成模式或分辨率失效。");
  }
  const target = deps.currentTarget(request.target.targetId);
  if (!target || !sameTarget(target, request.target)) throw new Error("镜头源修订已变化，未派发。");
  if (deps.signal?.aborted) throw new Error("请求已取消，未派发。");

  const now = deps.now ?? Date.now;
  const proof = deps.verifyCreditOnly?.(request) ?? null;
  const reason = fundingReason(request, deps.approval, proof, now());
  if (reason || !proof) throw new Error(reason ?? "缺少可信赠金隔离凭证，已阻止 Seedance 请求。");
  const headers = authHeaders(request, deps);

  // DispatchLedger.reserve extracts `response_format` from `request.body` when task === "video".
  // Wrap a ledger-compatible envelope only if needed; check ledger.reserve behavior:
  // Wait: DispatchLedger.reserve reads `JSON.parse(request.body).response_format ?? ...`.
  // Let's pass an envelope with `response_format` to ledger OR check ledger.ts!
  const ledgerBody = canonicalJson({
    ...JSON.parse(request.body),
    response_format: {
      type: "video",
      duration: `${wire.duration}s`,
      resolution: wire.resolution,
      aspect_ratio: wire.ratio,
      delivery: "uri",
    },
  });
  deps.ledger.reserve({ ...request, body: ledgerBody }, proof);

  try {
    return await bounded(deps, async (signal) => {
      const res = await transportOnce(deps, signal, `${arkBase(deps)}/contents/generations/tasks`, headers, "POST", request.body);
      const raw: unknown = await res.json();
      const parsed = createTaskResponseSchema.safeParse(raw);
      if (!parsed.success) throw new Error("Seedance 任务创建回执缺少合法任务 ID。");
      deps.ledger.recordVideo(request.id, parsed.data.id, "queued");
      return {
        kind: "pending",
        requestId: request.id,
        responseId: parsed.data.id,
        message: `Seedance 异步任务已创建（${parsed.data.id}），仅按原账户轮询。`,
      };
    });
  } catch {
    const receipt = scopedReceipt(request, deps);
    if (!receipt.interaction_id && deps.ledger.find(request.id)?.state === "submitting") {
      deps.ledger.finish(request.id, "uncertain", null);
    }
    return {
      kind: "unknown",
      requestId: request.id,
      responseId: receipt.interaction_id,
      message: "Seedance 提交或回执异常，远端受理与费用待核对，未自动重试。",
    };
  }
}

/**
 * Polls `GET /contents/generations/tasks/{id}` once and downloads the signed MP4 URL upon `succeeded`.
 */
export async function resumeSeedanceVideo(
  value: PreparedRequest | string,
  deps: SeedanceExecutionDependencies,
): Promise<OmniJobResult> {
  const { request, expected } = recoverSeedance(value, deps);
  checkCurrentScope(request, deps, false);
  const receipt = scopedReceipt(request, deps);
  if (receipt.stopped) {
    return { kind: "cancelled-local", requestId: request.id, responseId: receipt.interaction_id, message: "任务已停止查询。" };
  }
  if (!receipt.interaction_id) {
    return { kind: "unknown", requestId: request.id, responseId: null, message: "缺少 Seedance 远端任务 ID，禁止重新提交。" };
  }
  if (deps.ledger.find(request.id)?.state !== "submitting") {
    return { kind: "closed", requestId: request.id, responseId: receipt.interaction_id, message: "任务已处于终态。" };
  }
  const headers = authHeaders(request, deps);
  const taskId = receipt.interaction_id;

  try {
    return await bounded(deps, async (signal) => {
      const res = await transportOnce(deps, signal, `${arkBase(deps)}/contents/generations/tasks/${taskId}`, headers, "GET");
      const parsed = getTaskResponseSchema.safeParse(await res.json());
      if (!parsed.success || parsed.data.id !== taskId) throw new Error("Seedance 任务状态回执无效。");
      const status = parsed.data.status;
      deps.ledger.recordVideo(request.id, taskId, status);

      if (status === "queued" || status === "running") {
        return { kind: "pending", requestId: request.id, responseId: taskId, message: `Seedance 远端状态：${status}` };
      }
      if (status !== "succeeded") {
        deps.ledger.finish(request.id, "uncertain", taskId);
        return {
          kind: status === "cancelled" ? "cancelled" : "failed",
          requestId: request.id,
          responseId: taskId,
          message: `Seedance 任务终态：${status}${parsed.data.error?.message ? `（${parsed.data.error.message}）` : ""}`,
        };
      }

      const videoUrl = parsed.data.content?.video_url;
      if (!videoUrl) throw new Error("Seedance 任务已完成但缺少视频下载地址。");
      const parsedUrl = new URL(videoUrl);
      if (parsedUrl.protocol !== "https:" && parsedUrl.hostname !== "127.0.0.1" && parsedUrl.hostname !== "localhost") {
        throw new Error("Seedance 回片下载地址必须使用 HTTPS。");
      }
      // Download signed asset URL WITHOUT leaking Authorization header to third-party CDN!
      const download = await transportOnce(deps, signal, parsedUrl.toString(), {}, "GET");
      const reader = download.body?.getReader();
      if (!reader) throw new Error("Seedance 视频下载流为空。");
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (signal.aborted) throw new Error("下载已中止。");
          if (part.done) break;
          total += part.value.length;
          if (total > MAX_VIDEO_BYTES) throw new Error("Seedance 视频回片超出本地大小上限。");
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
      const bytes = Buffer.concat(chunks, total);
      if (!isMp4(bytes)) throw new Error("Seedance 下载内容不是合法 MP4 文件。");

      const candidate: VideoCandidate = {
        mimeType: "video/mp4",
        bytes,
        digest: digest(bytes),
        expectedDurationSeconds: expected.duration,
        expectedResolution: expected.resolution,
      };
      const persisted = await deps.persistCandidate?.({ requestId: request.id, responseId: taskId, candidate });
      if (deps.ledger.find(request.id)?.state !== "submitting") {
        return { kind: "closed", requestId: request.id, responseId: taskId, message: "任务已有终态。" };
      }
      const currentTgt = deps.currentTarget(request.target.targetId);
      const stale = persisted === "stale" || !currentTgt || !sameTarget(currentTgt, request.target);
      deps.ledger.finish(request.id, stale ? "stale" : "candidate", taskId);
      return { kind: stale ? "stale" : "candidate", requestId: request.id, responseId: taskId, candidate };
    });
  } catch {
    return {
      kind: "unknown",
      requestId: request.id,
      responseId: taskId,
      message: "Seedance 查询或回片下载异常，保留任务 ID 以便恢复，未重复扣费。",
    };
  }
}

/**
 * Cancels a queued/running Seedance task via official `DELETE /contents/generations/tasks/{id}`.
 */
export async function cancelSeedanceVideo(
  value: PreparedRequest | string,
  deps: SeedanceExecutionDependencies,
): Promise<OmniJobResult> {
  const { request } = recoverSeedance(value, deps);
  checkCurrentScope(request, deps, false);
  const receipt = scopedReceipt(request, deps);
  if (deps.ledger.find(request.id)?.state !== "submitting") {
    return { kind: "closed", requestId: request.id, responseId: receipt.interaction_id, message: "任务已处于终态。" };
  }
  const taskId = receipt.interaction_id;
  deps.ledger.stopVideo(request.id);
  if (!taskId) {
    return { kind: "cancelled-local", requestId: request.id, responseId: null, message: "尚无远端任务 ID，已标记本地停止。" };
  }
  try {
    const headers = authHeaders(request, deps);
    await bounded(deps, async (signal) => {
      await transportOnce(deps, signal, `${arkBase(deps)}/contents/generations/tasks/${taskId}`, headers, "DELETE");
    });
    deps.ledger.finish(request.id, "uncertain", taskId);
    return {
      kind: "cancelled",
      requestId: request.id,
      responseId: taskId,
      message: `已向火山方舟发送取消请求（${taskId}）；最终计费以账单结算为准。`,
    };
  } catch {
    return {
      kind: "cancelled-local",
      requestId: request.id,
      responseId: taskId,
      message: "已停止本地轮询，但远端取消请求未确认，不释放预占额度。",
    };
  }
}
