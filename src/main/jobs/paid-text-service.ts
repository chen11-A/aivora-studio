import { gptCatalogEvidence } from "./gpt-catalog-gate";
import { isXaiApiBase, supportsXaiModel } from "../../shared/xai-api";
import { runXaiText } from "../providers/xai-http";
import { trackPaidGeneration } from "./in-flight-generation";
import { defaultProviderRateLimiter, resolveProviderGlobalConcurrencyLimit } from "./provider-rate-limiter";
import { createHash } from "node:crypto";
import { CHATGPT_MEDIA_UNSUPPORTED, isChatGptScriptModel } from "../../shared/types/provider";
import type { OAuthManager } from "../auth/auth-manager";
import { completeChatGptResponsesText } from "../auth/chatgpt-oauth";
import {
  DEFAULT_GEMINI_DIRECTOR_MAX_OUTPUT_TOKENS,
  runGeminiDirectorChatWithUsage,
  type GeminiTokenUsage,
} from "../providers/gemini-official-adapter";
import { runOpenAiChatCompletion } from "../providers/openai-compat-adapter";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import {
  authorizeAndReserveBudget,
  getProjectBudgetSummary,
  markBudgetEntryDispatched,
  releaseUnsentBudget,
  type BudgetLedgerEntry,
  quotePaidAction,
  settleBudgetEntry,
} from "./budget-ledger";
import { estimateTextUsageCents } from "./budget-pricing";
import { checkOutboundAccess, textOutboundScope, type OutboundBinding, type OutboundScope } from "./outbound-check";

export type BudgetedTextCallResult =
  | { ok: true; rawText: string; providerSummary: string; ledgerId?: string; usage?: GeminiTokenUsage | null }
  | { ok: false; budgetBlocked?: boolean; authBlocked?: boolean; message: string };

/** Subscription dispatches still respect project stops, without inventing an API charge. */
function textBudgetStop(summary: ReturnType<typeof getProjectBudgetSummary>) {
  if (summary.creditsOnly) return { ok: false as const, budgetBlocked: true as const,
    message: "仅用赠金，无法证明资金来源，禁止改走会员或实付。" };
  if (!summary.hardFreeze && summary.remainingCents !== 0) return null;
  return {
    ok: false as const,
    budgetBlocked: true as const,
    message: summary.hardFreeze
      ? "作品预算已冻结，未发送文本请求。"
      : "作品预算已用尽，未发送文本请求。",
  };
}

/**
 * Upfront headroom check for multi-scene director splits so a project budget cap
 * blocks the entire batch BEFORE firing Scene 1 rather than spending partial funds.
 */
export function checkMultiCallTextBudgetHeadroom(
  deps: { projects: ProjectStore; globalConfig: GlobalConfigStore },
  input: { projectId: string; promptLengths: number[]; purposeLabel: string; maxOutputTokens?: number },
): { ok: true; totalQuotedCents: number } | { ok: false; budgetBlocked: true; message: string } {
  const snap = deps.globalConfig.getSnapshot();
  const binding = snap.routing.script;
  if (!binding || input.promptLengths.length === 0) {
    return { ok: true, totalQuotedCents: 0 };
  }
  const summary = deps.projects.withProjectDb(input.projectId, (db) =>
    getProjectBudgetSummary(db, input.projectId),
  );
  const stop = textBudgetStop(summary);
  if (stop) return stop;
  try { gptCatalogEvidence(snap, binding, "script"); }
  catch (err) { return { ok: false, budgetBlocked: true, message: (err as Error).message }; }
  if (binding.source === "oauth") return { ok: true, totalQuotedCents: 0 };
  if (summary.maxBudgetCents > 0 &&
      snap.providers.some(p => p.id === binding.sourceId && p.protocol === "xai-official"))
    return { ok: false, budgetBlocked: true, message: "xAI 文本最终计价未知，有预算上限时拦截整批请求。" };
  const maxOut = Math.max(256, Math.round(input.maxOutputTokens ?? DEFAULT_GEMINI_DIRECTOR_MAX_OUTPUT_TOKENS));
  if (!Number.isSafeInteger(maxOut)) return { ok: false, budgetBlocked: true, message: "输出上限无效，未发送。" };
  const totalQuotedCents = input.promptLengths.reduce(
    (sum, len) =>
      sum +
      quotePaidAction({ kind: "text", modelId: binding.modelId, inputChars: len, maxOutputTokens: maxOut }).quotedCents,
    0,
  );
  if (summary.maxBudgetCents > 0 && summary.remainingCents !== null && summary.remainingCents < totalQuotedCents) {
    return {
      ok: false,
      budgetBlocked: true,
      message: `作品预算上限拦截：${input.purposeLabel}共需 ${input.promptLengths.length} 次文本模型请求（按输出上限 ${maxOut} tokens 预估 $${(totalQuotedCents / 100).toFixed(2)}），超过当前剩余预算 $${(summary.remainingCents / 100).toFixed(2)}，已拦截发送。请在「模型中心」调整作品预算上限后重试。`,
    };
  }
  return { ok: true, totalQuotedCents };
}

/**
 * F16 unified paid text-model entrypoint for Director split & Action polish:
 * - Routes all API-key text model calls (`gemini-official`, `openai-chat`, etc.) strictly
 *   through SQLite `budget_ledger` (atomic reserve before dispatch -> usage-reconciled settlement).
 * - Enforces explicit `max_output_tokens` on Gemini requests and reconciles returned token usage
 *   (including thinking tokens) against the ledger so subsequent calls honor real consumption.
 */
export async function runBudgetedTextModelCall(
  deps: {
    projects: ProjectStore;
    globalConfig: GlobalConfigStore;
    oauth: OAuthManager;
    fetcher: typeof fetch;
  },
  input: {
    projectId: string;
    shotId?: string | null;
    purpose: string;
    systemPrompt: string;
    userPrompt: string;
    maxOutputTokens?: number;
    beforeDispatch?: () => void;
    onReserved?: (ledgerId: string) => void;
    outbound?: OutboundBinding;
    scope?: OutboundScope;
  },
): Promise<BudgetedTextCallResult> {
  const snap = deps.globalConfig.getSnapshot();
  const binding = snap.routing.script;
  if (!binding) {
    return { ok: false, message: "未配置剧本模型" };
  }

  const scope = textOutboundScope([input.systemPrompt, input.userPrompt], input.scope);
  let outbound: OutboundBinding;
  let observed: string | null;
  try {
    observed = gptCatalogEvidence(snap, binding, "script");
    outbound = checkOutboundAccess(deps.projects, deps.globalConfig, input.projectId, binding, scope, input.outbound);
  } catch (error) {
    return { ok: false, authBlocked: true, message: error instanceof Error ? error.message : "外发授权不可用。" };
  }
  const beforeDispatch = () => {
    checkOutboundAccess(deps.projects, deps.globalConfig, input.projectId, binding, scope, outbound);
    if (observed !== gptCatalogEvidence(deps.globalConfig.getSnapshot(), binding, "script"))
      throw Error("GPT 目录依据已变化，请重新确认。");
    input.beforeDispatch?.();
  };

  if (binding.source === "oauth") {
    if (binding.sourceId !== "chatgpt-web") {
      return { ok: false, authBlocked: true, message: "此会员登录尚未开放文字调用，请重新选择已授权的连接。" };
    }
    if (!isChatGptScriptModel(binding.modelId)) return { ok: false, message: CHATGPT_MEDIA_UNSUPPORTED };
    const checkBudget = () => deps.projects.withProjectDb(input.projectId, db =>
      textBudgetStop(getProjectBudgetSummary(db, input.projectId)),
    );
    const available = () => {
      const state = deps.globalConfig.getSnapshot();
      const route = state.routing.script;
      const account = state.oauthAccounts.find(item => item.providerId === binding.sourceId);
      return route?.source === "oauth" && route.sourceId === binding.sourceId && route.modelId === binding.modelId &&
        account?.status === "connected" && !!account.catalog && account.models.includes(binding.modelId);
    };
    const changed = { ok: false, authBlocked: true, message: "账号或可用目录已变化，请重新读取并确认文字模型。" } as const;
    if (!available()) return changed;
    const blocked = checkBudget();
    if (blocked) return blocked;
    const key = `chatgpt-oauth:${binding.sourceId}`;
    const release = await defaultProviderRateLimiter.acquire(key, 4, undefined, { capability: "text", globalLimit: 4 });
    try {
      let token: string;
      try {
        if (!available()) return changed;
        checkOutboundAccess(deps.projects, deps.globalConfig, input.projectId, binding, scope, outbound);
        token = await deps.oauth.getValidAccessToken("chatgpt-web");
        if (!available()) return changed;
        const stopped = checkBudget();
        if (stopped) return stopped;
        beforeDispatch();
      } catch (error) {
        return { ok: false, authBlocked: true, message: error instanceof Error ? error.message : "登录或授权已变化。" };
      }
      const rawText = await completeChatGptResponsesText(
        {
          model: binding.modelId,
          text: input.userPrompt,
          instructions: input.systemPrompt,
          accessToken: token,
        },
        defaultProviderRateLimiter.monitor(key, "text", deps.fetcher),
      );
      if (!available()) throw new Error("请求返回时账号或模型已变化，未采用该结果，请先核对原任务。");
      checkOutboundAccess(deps.projects, deps.globalConfig, input.projectId, binding, scope, outbound);
      return { ok: true, rawText, providerSummary: `ChatGPT 网页账号 · ${binding.modelId}` };
    } finally {
      release();
    }
  }

  const creds = deps.globalConfig.getProviderCredentials(binding.sourceId);
  if (!creds || !creds.apiKey) {
    return { ok: false, message: "所选剧本厂家缺少可用 API Key，请在模型中心补全" };
  }
  const isXai = creds.view.protocol === "xai-official";
  if (isXai && (!isXaiApiBase(creds.view.baseUrl) || !supportsXaiModel("script", binding.modelId)))
    return { ok: false, message: "xAI 文本连接不匹配，请重新选择官方目录模型。" };
  if (!creds.view.enabled || !creds.view.models.includes(binding.modelId) || !["gemini-official", "openai-chat", "xai-official"].includes(creds.view.protocol)) return { ok: false, message: "所选文本模型不可用或协议不支持文本，请在模型中心重新选择。" };

  const maxOutputTokens = Math.max(
    256,
    Math.round(input.maxOutputTokens ?? DEFAULT_GEMINI_DIRECTOR_MAX_OUTPUT_TOKENS),
  );
  if (!Number.isSafeInteger(maxOutputTokens)) return { ok: false, budgetBlocked: true, message: "输出上限无效，未发送。" };
  const quote = quotePaidAction({
    kind: "text",
    modelId: binding.modelId,
    inputChars: input.systemPrompt.length + input.userPrompt.length,
    maxOutputTokens,
  });
  const inputSha256 = createHash("sha256")
    .update(
      JSON.stringify({
        kind: "text",
        projectId: input.projectId,
        shotId: input.shotId ?? null,
        purpose: input.purpose,
        providerId: binding.sourceId,
        modelId: binding.modelId,
        maxOutputTokens,
        userPrompt: input.userPrompt,
      }),
    )
    .digest("hex");

  const checkXaiBudget = (db: Parameters<typeof getProjectBudgetSummary>[0]) => {
    if (isXai) {
      const summary = getProjectBudgetSummary(db, input.projectId);
      if (summary.maxBudgetCents > 0 || summary.hardFreeze)
        throw new Error("xAI 文本最终计价未知，预算有上限或冻结时未发送。");
    }
  };
  let entry: BudgetLedgerEntry;
  try {
    entry = deps.projects.withProjectDb(input.projectId, (db) => {
      checkXaiBudget(db);
      return authorizeAndReserveBudget(db, {
        projectId: input.projectId,
        shotId: input.shotId ?? null,
        kind: "text",
        quotedCents: quote.quotedCents,
        inputSha256,
        providerLabel: creds.view.name,
        modelId: binding.modelId,
        note: input.purpose.slice(0, 100),
      });
    });
  } catch (err) {
    return {
      ok: false,
      budgetBlocked: true,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  const ledgerId = entry.id;
  let settledOnServer = false;
  let dispatched = false;
  const finish = trackPaidGeneration(input.projectId, ledgerId);
  let releaseSlot: (() => void) | null = null;
  try {
    input.onReserved?.(ledgerId);
    releaseSlot = await defaultProviderRateLimiter.acquire(`${creds.view.protocol}:${binding.sourceId}`, 4, undefined, { capability: "text", globalLimit: resolveProviderGlobalConcurrencyLimit(creds.view.protocol, creds.view.baseUrl) });
    const current = deps.globalConfig.getProviderCredentials(binding.sourceId);
    const currentBinding = deps.globalConfig.getSnapshot().routing.script;
    if (!current || !current.view.enabled || current.view.protocol !== creds.view.protocol || current.view.baseUrl !== creds.view.baseUrl || current.apiKey !== creds.apiKey || currentBinding?.source !== "provider" || currentBinding.sourceId !== binding.sourceId || currentBinding.modelId !== binding.modelId || !current.view.models.includes(binding.modelId)) throw new Error("文本模型或授权已变化，请重新确认。");
    deps.projects.withProjectDb(input.projectId, (db) =>
      markBudgetEntryDispatched(db, entry, null, () => { checkXaiBudget(db); beforeDispatch(); }),
    );
    dispatched = true;
    let rawText = "";
    let usage: GeminiTokenUsage | null = null;
    if (creds.view.protocol === "gemini-official") {
      const gemRes = await runGeminiDirectorChatWithUsage(
        {
          baseUrl: creds.view.baseUrl,
          apiKey: creds.apiKey,
          modelId: binding.modelId,
          systemPrompt: input.systemPrompt,
          userPrompt: input.userPrompt,
          maxOutputTokens,
        },
        defaultProviderRateLimiter.monitor(`${creds.view.protocol}:${binding.sourceId}`, "text", deps.fetcher),
      );
      rawText = gemRes.text;
      usage = gemRes.usage;
      if (usage) {
        const resolvedUsage = usage;
        const reconciledCents = estimateTextUsageCents({ modelId: binding.modelId, ...resolvedUsage });
        deps.projects.withProjectDb(input.projectId, (db) =>
          settleBudgetEntry(db, ledgerId, "succeeded", {
            reconciledEstimatedCents: reconciledCents,
            note: `实测用量 in=${resolvedUsage.inputTokens} out=${resolvedUsage.outputTokens} thought=${resolvedUsage.thoughtTokens}（上限 ${maxOutputTokens}，按费率校对暂估 $${(reconciledCents / 100).toFixed(2)}，以账单为准）`,
          }),
        );
      } else {
        deps.projects.withProjectDb(input.projectId, (db) =>
          settleBudgetEntry(db, ledgerId, "unknown", {
            note: `远端已返回但未附带 token 用量（待核对，保留保守预留 $${(quote.quotedCents / 100).toFixed(2)}，不按零费用或已实扣记账）`,
          }),
        );
      }
      settledOnServer = true;
      if (!rawText) {
        throw new Error(
          gemRes.status === "incomplete"
            ? `Gemini 输出达到上限（${maxOutputTokens} tokens）未返回完整文本，实际用量已计入账本`
            : "Gemini 未返回剧本拆镜文本",
        );
      }
    } else if (isXai) {
      const result = await runXaiText({
        baseUrl: creds.view.baseUrl, apiKey: creds.apiKey, modelId: binding.modelId,
        systemPrompt: input.systemPrompt, userPrompt: input.userPrompt, maxOutputTokens,
      }, defaultProviderRateLimiter.monitor(`${creds.view.protocol}:${binding.sourceId}`, "text", deps.fetcher));
      rawText = result.text;
      deps.projects.withProjectDb(input.projectId, db => settleBudgetEntry(db, ledgerId,
        result.receipt ? "succeeded" : "unknown",
        result.receipt ?? { note: "xAI 已返回完整文字，缺少费用回执，请先核对原单。" }));
      settledOnServer = true;
    } else {
      const result = await runOpenAiChatCompletion(
        {
          baseUrl: creds.view.baseUrl,
          apiKey: creds.apiKey,
          modelId: binding.modelId,
          systemPrompt: input.systemPrompt,
          userPrompt: input.userPrompt, maxOutputTokens,
        },
        defaultProviderRateLimiter.monitor(`${creds.view.protocol}:${binding.sourceId}`, "text", deps.fetcher),
      );
      rawText = result.text;
      usage = result.usage;
      const measured = result.usage;
      deps.projects.withProjectDb(input.projectId, db => {
        if (!measured) return settleBudgetEntry(db, ledgerId, "unknown", {
          note: "兼容文本已返回，用量回执缺失或矛盾。保留预占，请核对原单，勿重复提交。",
        });
        settleBudgetEntry(db, ledgerId, "succeeded", {
          reconciledEstimatedCents: estimateTextUsageCents({ modelId: binding.modelId,
            inputTokens: measured.inputTokens, outputTokens: measured.outputTokens + measured.thoughtTokens }),
          note: `回执输入 ${measured.inputTokens}，输出 ${measured.outputTokens + measured.thoughtTokens}（含推理），仅按本机费率暂估，实付以账单为准。`,
        });
      });
      settledOnServer = true;
      if (result.incomplete) throw Error("模型未完整结束或超出请求上限，未采用正文，请核对原单。");
    }
    return {
      ok: true,
      rawText,
      providerSummary: `${creds.view.name} · ${binding.modelId}`,
      ledgerId,
      usage,
    };
  } catch (err) {
    if (!settledOnServer) {
      deps.projects.withProjectDb(input.projectId, (db) =>
        dispatched
          ? settleBudgetEntry(db, ledgerId, "unknown")
          : releaseUnsentBudget(db, ledgerId, "发送前已拦截，未产生远端请求"),
      );
    }
    throw err;
  } finally {
    releaseSlot?.();
    finish();
  }
}
