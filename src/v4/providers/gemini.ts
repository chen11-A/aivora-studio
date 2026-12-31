import { z } from "zod";
import { canonicalJson } from "../core/json";
import {
  capabilityReason, digest, fundingReason, requestId, sameTarget,
  type Approval, type CreditEvidence, type ModelCapability, type PreparedRequest, type ProviderScope, type Target,
} from "./contracts";
import { DispatchLedger } from "./ledger";

import type {OperatorPromoEvidence} from "./operator-promo";

type Transport = (url: string, init: RequestInit) => Promise<Response>;
export interface ExecutionDependencies {
  readonly ledger: DispatchLedger;
  readonly currentCapability: (task: PreparedRequest["task"]) => ModelCapability | null;
  readonly currentTarget: (targetId: string) => Target | null;
  readonly approval: Approval | null;
  // A backend-only budget authority. Default absence denies all remote dispatch.
  // Never construct this from a renderer flag or a displayed credit balance.
  readonly verifyCreditOnly?: (request: PreparedRequest) => CreditEvidence | null;
  /** Only the OpenAI director adapter may consume this independently signed human proof. */
  readonly verifyOperatorPromoOnly?: (request: PreparedRequest) => OperatorPromoEvidence | null;
  readonly resolveCredential: (scope: ProviderScope) => string | null;
  readonly transport: Transport;
  readonly signal?: AbortSignal;
  readonly timeoutMs: number;
  readonly now?: () => number;
}
export type CandidateResult<T> = {
  readonly kind: "candidate";
  readonly requestId: string;
  readonly scope: ProviderScope;
  readonly target: Target;
  readonly responseId: string;
  readonly candidate: T;
};
export type ExecutionResult<T> = CandidateResult<T> | {
  readonly kind: "stale";
  readonly requestId: string;
  readonly responseId: string;
};
/** Local runtime validator remains authoritative, not the remote model's self-reported JSON compliance. */
export type DirectorValidator<T> = (value: unknown) => T;
export interface ImageCandidate {
  readonly mimeType: "image/png" | "image/jpeg";
  readonly bytes: Uint8Array;
  readonly digest: string;
}
const responseSchema = z.object({
  responseId: z.string().min(1),
  modelVersion: z.string().min(1),
  candidates: z.array(z.object({
    finishReason: z.literal("STOP"),
    content: z.object({
      parts: z.array(z.object({
        thought: z.boolean().optional(),
        text: z.string().optional(),
        inlineData: z.object({ mimeType: z.string(), data: z.string() }).optional(),
      })).min(1),
    }),
  })).length(1),
});
const responseIdSchema = z.object({ responseId: z.string().min(1) });

function assertCurrent(request: PreparedRequest, deps: ExecutionDependencies, now: number): void {
  const current = deps.currentCapability(request.task);
  const target = deps.currentTarget(request.target.targetId);
  if (!current || capabilityReason(current, request.scope, request.task, now) ||
      !target || !sameTarget(target, request.target) ||
      (request.task === "image" && canonicalJson(current.imageModalities) !==
        canonicalJson(JSON.parse(request.body).generationConfig.responseModalities))) throw new Error("当前账户、能力或工程源修订已变化。");
}
function verifiedBody(request: PreparedRequest): void {
  const { id, ...payload } = request;
  if (id !== requestId(payload)) throw new Error("生成请求内容已变化，需重新授权。");
}
function parseImage(parts: z.infer<typeof responseSchema>["candidates"][number]["content"]["parts"]): ImageCandidate {
  const images = parts.filter(part => !part.thought && part.inlineData).map(part => part.inlineData!);
  if (images.length !== 1) throw new Error("模型没有返回一张有效候选图片。");
  const { mimeType, data } = images[0]!;
  const bytes = Buffer.from(data, "base64");
  if (!data || bytes.toString("base64") !== data) throw new Error("图片编码无效。");
  const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 &&
    bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;
  if (!((mimeType === "image/png" && png) || (mimeType === "image/jpeg" && jpeg))) throw new Error("图片格式与响应不符。");
  // Header verification only. Media must decode and preserve the result before adoption.
  return { mimeType: mimeType as ImageCandidate["mimeType"], bytes, digest: digest(bytes) };
}
export async function executeDirector<T>(request: PreparedRequest, deps: ExecutionDependencies, validate: DirectorValidator<T>): Promise<ExecutionResult<T>> {
  if (request.task !== "director") throw new Error("任务能力不匹配。");
  return execute(request, deps, parts => {
    const text = parts.filter(part => !part.thought).map(part => part.text ?? "").join("");
    try {
      const payload:unknown=JSON.parse(text),payloadSha256=digest(canonicalJson(payload));
      return {candidate:validate(payload),payloadSha256};
    } catch { throw new Error("导演候选未通过本地结构或业务校验。"); }
  });
}
export async function executeImage(request: PreparedRequest, deps: ExecutionDependencies): Promise<ExecutionResult<ImageCandidate>> {
  if (request.task !== "image") throw new Error("任务能力不匹配。");
  return execute(request, deps, parts=>({candidate:parseImage(parts)}));
}

async function execute<T>(
  request: PreparedRequest,
  deps: ExecutionDependencies,
  decode: (parts: z.infer<typeof responseSchema>["candidates"][number]["content"]["parts"]) => {candidate:T;payloadSha256?:string},
): Promise<ExecutionResult<T>> {
  request = Object.freeze({ ...request, scope: Object.freeze({ ...request.scope }), target: Object.freeze({ ...request.target }) });
  verifiedBody(request);
  if ((request.scope.provider ?? "google") !== "google") throw new Error("请求供应商与 Gemini adapter 不匹配。");
  const now = deps.now ?? Date.now;
  if (!Number.isSafeInteger(deps.timeoutMs) || deps.timeoutMs <= 0 || deps.timeoutMs > 2_147_483_647) throw new Error("请求超时设置无效。");
  if (deps.signal?.aborted) throw new Error("请求已取消，未派发。");
  assertCurrent(request, deps, now());
  const proof = deps.verifyCreditOnly?.(request) ?? null;
  const reason = fundingReason(request, deps.approval, proof, now());
  if (reason || !proof) throw new Error(reason ?? "没有可信赠金凭据。");
  const secret = deps.resolveCredential(request.scope);
  if (!secret?.trim()) throw new Error("当前账户没有可用密钥。");
  // Re-check directly before reserving. No await between this check and sending.
  assertCurrent(request, deps, now());
  const finalReason = fundingReason(request, deps.approval, proof, now());
  if (finalReason) throw new Error(finalReason);
  if (deps.signal?.aborted) throw new Error("请求已取消，未派发。");
  deps.ledger.reserve(request, proof);

  const own = new AbortController();
  const signal = deps.signal ? AbortSignal.any([deps.signal, own.signal]) : own.signal;
  const timer = setTimeout(() => own.abort(), deps.timeoutMs);
  let abortListener: (() => void) | undefined;
  let responseId: string | null = null;
  let payloadSha256:string|null=null;
  let terminal: "candidate" | "stale" | "uncertain" = "uncertain";
  try {
    const interrupted = new Promise<never>((_resolve, reject) => {
      abortListener = () => reject(new Error("请求已取消或超时；可能已被服务商受理，暂不重试。"));
      if (signal.aborted) abortListener();
      else signal.addEventListener("abort", abortListener, { once: true });
    });
    const operation = async (): Promise<unknown> => {
      if (signal.aborted) throw new Error("请求已取消。");
      const url = `https://generativelanguage.googleapis.com/${request.scope.apiVersion}/models/${request.scope.model}:generateContent`;
      // No retries, redirects, continuations, alternate provider or inherited credentials.
      let response: Response;
      try {
        response = await deps.transport(url, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": secret },
          body: request.body,
          redirect: "error",
          signal,
        });
      } catch { throw new Error("生成请求通信失败；受理及费用尚未核实。"); }
      if (!response.ok) throw new Error(`生成请求失败（HTTP ${response.status}），不自动重试。`);
      try { return await response.json(); } catch { throw new Error("模型响应不是有效 JSON。"); }
    };
    const raw = await Promise.race([interrupted, operation()]);
    if (signal.aborted) throw new Error("请求已取消或超时；费用尚未核实。");
    const identified = responseIdSchema.safeParse(raw);
    if (identified.success) responseId = identified.data.responseId;
    const parsed = responseSchema.safeParse(raw);
    if (!parsed.success) throw new Error("模型返回不完整或未正常结束，不能采用。");
    const response = parsed.data;
    if (response.modelVersion !== request.scope.modelVersion) throw new Error("回片实际模型版本与授权不一致。");
    try { assertCurrent(request, deps, now()); } catch {
      terminal = "stale";
      return { kind: "stale", requestId: request.id, responseId: response.responseId };
    }
    const decoded = decode(response.candidates[0]!.content.parts);
    payloadSha256=decoded.payloadSha256??null;
    terminal = "candidate";
    return {
      kind: "candidate", requestId: request.id, scope: request.scope, target: request.target,
      responseId: response.responseId, candidate:decoded.candidate,
    };
  } finally {
    clearTimeout(timer);
    if (abortListener) signal.removeEventListener("abort", abortListener);
    // Successful media/text does NOT settle actual bill or release the upper bound.
    deps.ledger.finish(request.id, terminal, responseId, terminal==="candidate"?payloadSha256:null);
  }
}
