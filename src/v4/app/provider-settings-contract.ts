import {
  isRetiredModelListing,
  type ProviderAccountScope,
  type ProviderModelListing,
} from "../providers/discovery";
import { quoteMaxCostCeiling } from "../providers/pricing";
import type { AutonomyTier, FundingTier } from "../providers/runtime-store";

export const modelTasks = ["director", "image", "video", "voice", "speech-alignment", "vision"] as const;
export type ModelTask = typeof modelTasks[number];
export function isModelTask(task: unknown): task is ModelTask {
  return modelTasks.some(value => value === task);
}
/** Implemented adapter families only. Directory membership does NOT attest per-model capability or funding. */
export function hasProviderTaskAdapter(provider: unknown, task: unknown): boolean {
  if (!isModelTask(task)) return false;
  if (provider === "google") return ["director", "image", "video", "voice", "speech-alignment"].includes(task);
  if (provider === "openai") return ["director", "image", "vision"].includes(task);
  if (provider === "volcengine") return task === "video";
  return false;
}
export type AccountView = {
  videoOnly?: boolean;
  scope: ProviderAccountScope;
  label: string;
  models: readonly ProviderModelListing[];
  checkedAt?: number;
  fundingVerifiedUntil?: number;
  baseUrl?: string;
  fundingTier?: FundingTier;
  grantCeilingMicrosUsd?: number;
  heldMicrosUsd?: number;
  settledMicrosUsd?: number;
  cooldownUntilMs?: number;
  lastRateLimitReason?: string;
};
export type RouteView = { task: ModelTask; accountId: string; credentialRevision: string; modelId: string };
export function listedRouteChoices(accounts: readonly AccountView[], task: ModelTask, now = Date.now()) {
  return accounts
    .filter(account => (!account.videoOnly || task === "video") && hasProviderTaskAdapter(account.scope.provider, task))
    .flatMap(account =>
      account.models
        .filter(model => model.status === "listed-only" && !isRetiredModelListing(model, now))
        .map(model => ({ account, model })),
    );
}
// Static adapter compatibility only. No listing, price or manual entry proves access.
function chooserSupports(provider: ProviderAccountScope["provider"], task: ModelTask, model: ProviderModelListing, now: number) {
  const {id, methods} = model;
  if (!hasProviderTaskAdapter(provider, task) || typeof id !== "string" || !id || id.trim() !== id) return false;
  if (provider === "google") {
    if (task === "video") return id === "gemini-omni-1.2-flash";
    if (task === "voice") return /^gemini-3\.8-flash(?:-lite)?-tts$/.test(id);
    if (task === "speech-alignment") return id === "gemini-transcribe-1";
    // Only the director and image adapters use :generateContent.
    if (methods != null && (!Array.isArray(methods) || (methods.length && !methods.includes("generateContent")))) return false;
    if (task === "image") return /^gemini-(?:2\.5|3(?:\.\d+)?)-(?:flash|pro)-image(?:-preview)?$/.test(id);
    return task === "director" && /^gemini-(?:2\.5|3(?:\.\d+)?)-(?:flash(?:-lite)?|pro)(?:-preview)?(?:-\d{2}-\d{2})?$/.test(id);
  }
  if (provider === "volcengine") {
    return task === "video" && /^(?:doubao-)?seedance-\d+(?:[.-]\d+)?(?:-(?:pro|lite|fast|t2v|i2v|mini|turbo))*(?:-\d{6})?$/.test(id);
  }
  if (provider !== "openai") return false;
  if (task === "image") return /^gpt-image-1(?:\.5|-mini)?(?:-\d{4}-\d{2}-\d{2})?$/.test(id);
  const general = /^(?:gpt-4o(?:-mini)?|gpt-(?:4\.1|5)(?:-mini|-nano)?)(?:-\d{4}-\d{2}-\d{2})?$/;
  const reasoning = /^(?:o3(?:-mini)?|o4-mini)(?:-\d{4}-\d{2}-\d{2})?$/;
  return (general.test(id) || (task === "director" && reasoning.test(id))) &&
    quoteMaxCostCeiling(provider, id, task, {}, now) !== null;
}
export function compatibleRouteChoices(accounts: readonly AccountView[], task: ModelTask, now = Date.now()) {
  return listedRouteChoices(accounts, task, now).filter(({ account, model }) =>
    chooserSupports(account.scope.provider, task, model, now),
  );
}
export function compatibleRouteDraftReason(accounts: readonly AccountView[], route: RouteView, now = Date.now()): string | null {
  const problem = routeDraftReason(accounts, route, now);
  if (problem) return problem;
  const account = accounts.find(entry => entry.scope.accountId === route.accountId)!;
  const model = account.models.find(m => m.status === "listed-only" && m.id === route.modelId);
  return model && chooserSupports(account.scope.provider, route.task, model, now)
    ? null : "此型号与当前任务的兼容性待核，请重新选择";
}
/** Existing saved drafts are visible, never silently removed because the implementation or listing changed. */
export function routeDraftReason(accounts: readonly AccountView[], route: RouteView, now = Date.now()): string | null {
  const account = accounts.find(entry => entry.scope.accountId === route.accountId);
  if (!account) return "原账户不存在";
  if (account.videoOnly && route.task !== "video") return "原连接仅允许视频生成";
  if (!hasProviderTaskAdapter(account.scope.provider, route.task)) return "此供应商尚无该任务适配器";
  if (account.scope.credentialRevision !== route.credentialRevision) return "账户修订已变化";
  const listed = account.models.find(model => model.status === "listed-only" && model.id === route.modelId);
  if (!listed) return "当前目录中未列出原模型";
  const checked = account.checkedAt;
  if (!Number.isSafeInteger(now) || !checked || !Number.isSafeInteger(checked) || checked < 0 || checked > now ||
      now - checked >= 1_800_000) return "模型目录已过期，请刷新";
  if (isRetiredModelListing(listed, now)) return "原模型已停用或进入退役名单";
  return null;
}

export function isRouteDispatchReady(
  accounts: readonly AccountView[],
  route: RouteView,
  policy: { grantOnlyMode: boolean; pauseNewDispatches: boolean },
  now = Date.now(),
): { ready: boolean; reason: string | null } {
  if (policy.pauseNewDispatches) return { ready: false, reason: "已暂停新派发" };
  const draftErr = compatibleRouteDraftReason(accounts, route, now);
  if (draftErr) return { ready: false, reason: draftErr };
  const account = accounts.find(entry => entry.scope.accountId === route.accountId)!;
  if ((account.cooldownUntilMs ?? 0) > now) {
    return { ready: false, reason: account.lastRateLimitReason ?? "账户限流冷却中" };
  }
  const tier = account.fundingTier ?? "tier3_unverified";
  if (tier !== "tier3_unverified" && !(account.fundingVerifiedUntil && account.fundingVerifiedUntil > now))
    return { ready: false, reason: "缺独立有效资金证明，登记等级不代表免付费" };
  if (tier === "tier1_zero_paid") return { ready: true, reason: null };
  const quote = quoteMaxCostCeiling(account.scope.provider, route.modelId, route.task, {}, now);
  if (!quote) return { ready: false, reason: "模型单价未知，无法证明最大费用上界" };
  if (tier === "tier2_isolated_grant") {
    const ceiling = account.grantCeilingMicrosUsd ?? 0;
    const used = (account.heldMicrosUsd ?? 0) + (account.settledMicrosUsd ?? 0);
    if (ceiling <= 0 || ceiling - used < quote.maxMicrosUsd) {
      return { ready: false, reason: "隔离赠金额度不足" };
    }
    return { ready: true, reason: null };
  }
  if (policy.grantOnlyMode) {
    return { ready: false, reason: "赠金-only 已拦截未证明纯赠金账户（Tier 3）" };
  }
  return { ready: false, reason: "绑卡账户需逐笔确认报价" };
}

export type ProviderSettingsView = {
  secureStorage: boolean;
  ledgerTotals?: { heldMicrosUsd: number; settledMicrosUsd: number };
  accounts: AccountView[];
  routes: RouteView[];
  canDispatch: boolean;
  grantOnlyMode?: boolean;
  autonomyTier?: AutonomyTier;
  pauseNewDispatches?: boolean;
};
export type ProviderSettingsRequest =
  | { kind: "providerSettings" }
  | {
      kind: "saveProviderAccount";
      provider: ProviderAccountScope["provider"];
      label: string;
      apiKey: string;
      remoteProjectId?: string;
      baseUrl?: string;
      fundingTier?: FundingTier;
      grantCeilingMicrosUsd?: number;
    }
  | { kind: "setAccountFundingPolicy"; accountId: string; fundingTier: FundingTier; grantCeilingMicrosUsd: number; billingScope?: string }
  | { kind: "setRuntimePolicy"; grantOnlyMode?: boolean; autonomyTier?: AutonomyTier; pauseNewDispatches?: boolean }
  | { kind: "discoverProviderModels"; accountId: string }
  | { kind: "chooseProviderRoute"; task: ModelTask; accountId: string; modelId: string }
  | { kind: "clearProviderRoute"; task: ModelTask }
  | { kind: "removeProviderAccount"; accountId: string };
