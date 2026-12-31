import { createHash } from "node:crypto";
import {isOperatorPromoEvidence,type OperatorPromoEvidence} from "./operator-promo";
import { canonicalJson } from "../core/json";

export type ProviderTask = "director" | "image" | "video" | "vision" | "speech";
export type ProviderName = "google" | "openai" | "volcengine";
export interface ProviderScope {
  readonly provider?: ProviderName; // omitted only for original Google Phase 1 routes
  readonly accountId: string;
  readonly credentialRevision: string;
  readonly billingScope: string;
  readonly remoteProjectId: string;
  readonly organizationId?: string;
  readonly operatorPromoOnly?: true;
  readonly model: string;
  readonly modelVersion: string;
  readonly apiVersion: "v1beta" | "v1" | "v3";
}
export interface ModelCapability {
  readonly scope: ProviderScope;
  readonly task: ProviderTask;
  readonly sourceUrl: string;
  readonly checkedAt: number;
  readonly expiresAt: number;
  // Account discovery and model documentation must both establish this capability.
  // A model-list entry alone cannot establish structured-output or image support.
  readonly status: "verified" | "unknown" | "unsupported";
  readonly imageModalities?: readonly ("TEXT" | "IMAGE")[];
  readonly omni?: {
    readonly modes: readonly ("text" | "first-frame" | "first-last" | "references" | "extend")[];
    readonly resolutions: readonly ("360p" | "480p" | "720p" | "1080p" | "4k")[];
  };
  readonly seedance?: {
    readonly modes: readonly ("text" | "first-frame" | "first-last" | "references")[];
    readonly resolutions: readonly ("480p" | "720p" | "1080p")[];
    readonly maxDurationSec: number;
  };
  readonly visionImages?: boolean;
  readonly speechVoices?: readonly string[];
}
export interface Target {
  readonly projectId: string;
  readonly targetId: string;
  readonly revision: string;
}
export type JobInput = {
  readonly task: "director";
  readonly prompt: string;
  readonly schema: Record<string, unknown>;
  readonly maxOutputTokens: number;
} | {
  readonly task: "image";
  readonly prompt: string;
};
export interface PreparedRequest {
  readonly id: string;
  readonly task: ProviderTask;
  readonly scope: ProviderScope;
  readonly target: Target;
  readonly attemptId: string;
  readonly body: string;
}
export interface Approval {
  readonly requestId: string;
  readonly maxMicrosUsd: number;
  readonly expiresAt: number;
}
export interface CreditEvidence {
  readonly requestId: string;
  readonly billingScope: string;
  readonly proofId: string;
  readonly availableMicrosUsd: number;
  readonly boundMicrosUsd: number;
  readonly expiresAt: number;
  // Paid evidence is minted by the main-process budget gate, never inferred from a balance.
  readonly funding: "provider-enforced-credits-only" | "explicit-paid-once";
  /** Set by the local account check for this single paid approval. */
  readonly paidProvider?: ProviderName;
}
const paidEvidence = new WeakSet<CreditEvidence>();
export function markPaidApproval(proof:CreditEvidence) {
  if (proof.funding!=="explicit-paid-once") throw Error("实付授权类型无效。");
  paidEvidence.add(Object.freeze(proof));
  return proof;
}
export function isUntrustedPayment(proof: FundingEvidence){
  return proof.funding==="explicit-paid-once" && !paidEvidence.has(proof);
}
export type FundingEvidence=CreditEvidence|OperatorPromoEvidence;
export const digest = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
export const sameScope = (a: ProviderScope, b: ProviderScope): boolean => canonicalJson(a) === canonicalJson(b);
export const sameTarget = (a: Target, b: Target): boolean => canonicalJson(a) === canonicalJson(b);

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
export function validScope(scope: ProviderScope): boolean {
  const provider = scope.provider ?? "google";
  const versionOk = provider === "google"
    ? scope.apiVersion === "v1beta"
    : provider === "openai"
      ? scope.apiVersion === "v1"
      : provider === "volcengine" && scope.apiVersion === "v3";
  return versionOk && text(scope.model) && /^[a-zA-Z0-9_.-]+$/.test(scope.model) &&
    [scope.accountId, scope.credentialRevision, scope.billingScope, scope.remoteProjectId, scope.modelVersion].every(text);
}
export function capabilityReason(capability: ModelCapability, scope: ProviderScope, task: ProviderTask, now: number): string | null {
  if (!validScope(scope) || !sameScope(capability.scope, scope) || capability.task !== task) return "账户、模型版本或任务能力不匹配。";
  if (capability.status !== "verified" || !text(capability.sourceUrl) ||
      !Number.isFinite(capability.checkedAt) || !Number.isFinite(capability.expiresAt) ||
      capability.checkedAt > now || capability.expiresAt <= now) return "当前账户的模型能力未验证或已过期。";
  const provider = scope.provider ?? "google";
  if (task === "image" && provider === "google" && (!capability.imageModalities?.includes("IMAGE") ||
      capability.imageModalities.some(m => m !== "IMAGE" && m !== "TEXT") ||
      new Set(capability.imageModalities).size !== capability.imageModalities.length)) return "当前模型未验证所请求的生图模式。";
  if (task === "video") {
    if (provider === "google" && (!capability.omni?.modes.length || !capability.omni.resolutions.length)) return "未验证正式视频生成模式。";
    if (provider === "volcengine" && (!capability.seedance?.modes.length || !capability.seedance.resolutions.length)) return "未验证 Seedance 视频生成模式。";
    if (provider !== "google" && provider !== "volcengine") return "未验证正式视频生成模式。";
  }
  if (task === "vision" && (!capability.visionImages || (provider !== "openai" && provider !== "google"))) return "未验证已实现的实际图像输入能力。";
  if (task === "speech" && (provider !== "google" || !capability.speechVoices?.length)) return "当前语音合成路线或预设声线未验证；OpenAI 需另行接入 Realtime。";
  return null;
}
export function requestId(request: Omit<PreparedRequest, "id">): string {
  return digest(canonicalJson(request));
}
export function prepareRequest(
  capability: ModelCapability, target: Target, attemptId: string, input: JobInput, now = Date.now(),
): PreparedRequest {
  const { scope } = capability;
  if ((scope.provider ?? "google") !== "google") throw new Error("请使用对应供应商的正式 API 适配器。");
  const reason = capabilityReason(capability, scope, input.task, now);
  if (reason) throw new Error(reason);
  if (![target.projectId, target.targetId, target.revision, attemptId, input.prompt].every(text)) {
    throw new Error("生成请求缺少工程、源修订、尝试标识或提示词。");
  }
  if (input.task === "director" && (!Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens <= 0 ||
      input.schema.type !== "object")) throw new Error("导演请求必须包含对象结构及输出上限。");
  const generationConfig = input.task === "director" ? {
    candidateCount: 1,
    maxOutputTokens: input.maxOutputTokens,
    responseMimeType: "application/json",
    responseJsonSchema: input.schema,
  } : { candidateCount: 1, responseModalities: capability.imageModalities };
  const body = canonicalJson({
    contents: [{ role: "user", parts: [{ text: input.prompt }] }],
    generationConfig,
  });
  const request = {
    task: input.task, scope: Object.freeze({ ...scope }), target: Object.freeze({ ...target }), attemptId, body,
  };
  return Object.freeze({ ...request, id: requestId(request) });
}

export function validMoney(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}
export function fundingReason(request: PreparedRequest, approval: Approval | null, evidence: FundingEvidence | null, now: number): string | null {
  if (!approval || approval.requestId !== request.id || !validMoney(approval.maxMicrosUsd) ||
      !Number.isFinite(approval.expiresAt) || approval.expiresAt <= now) return "缺少有效、绑定本次请求的授权。";
  if (!evidence || isUntrustedPayment(evidence) || evidence.requestId !== request.id || evidence.billingScope !== request.scope.billingScope ||
      (request.scope.operatorPromoOnly===true&&evidence.funding!=="operator-verified-openai-promo-only") ||
      (evidence.funding !== "provider-enforced-credits-only" && evidence.funding !== "explicit-paid-once" &&
       (evidence.funding!=="operator-verified-openai-promo-only"||!isOperatorPromoEvidence(evidence,request))) || !text(evidence.proofId) ||
      !validMoney(evidence.availableMicrosUsd) || !validMoney(evidence.boundMicrosUsd) ||
      !Number.isFinite(evidence.expiresAt) || evidence.expiresAt <= now) return "无法证明仅扣除赠金，已阻止请求。";
  if (evidence.boundMicrosUsd > approval.maxMicrosUsd || evidence.boundMicrosUsd > evidence.availableMicrosUsd) {
    return "本次费用上界超出已批准额度或可用赠金。";
  }
  return null;
}
