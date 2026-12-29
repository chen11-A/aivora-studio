import { gptCatalogEvidence } from "./gpt-catalog-gate";
import { CHATGPT_RESOURCE } from "../auth/chatgpt-oauth";
import { getProjectBudgetSummary } from "./budget-policy";
import { createHash, randomUUID } from "node:crypto";
import type { ProjectStore } from "../storage/project-store";
import type { GlobalConfigStore } from "../storage/global-store";
import { assertOutboundRights } from "../storage/outbound-rights";
import { checkOutboundAccess, textOutboundScope, type OutboundBinding, type OutboundScope } from "./outbound-check";
import {
  authorizeAndReserveBudget,
  markBudgetEntryDispatched,
  releaseUnsentBudget,
  quotePaidAction,
  settleBudgetEntry,
} from "./budget-ledger";
import { trackPaidGeneration } from "./in-flight-generation";
import {
  defaultProviderRateLimiter,
  resolveProviderGlobalConcurrencyLimit,
} from "./provider-rate-limiter";

/**
 * Wraps a paid auxiliary text/vision fetch with atomic SQLite budget reservation,
 * rate limiting, pre-dispatch drift check, redirect blocking, and fail-closed UNKNOWN holds
 * (requiring explicit manual billing review before any identical retry).
 */
type TextRequest = {
  projects: ProjectStore;
  globalConfig?: GlobalConfigStore;
  outbound?: OutboundBinding;
  scope?: OutboundScope;
  projectId: string;
  shotId?: string;
  modelId: string;
  providerLabel: string;
  purpose: string;
  prompt: string;
  identity?: string;
  fetcher: typeof fetch;
  rateLimit?: { protocol: string; sourceId: string; baseUrl: string; capability: string };
  approvalId?: string;
  assertCurrent?: () => void;
};

export function budgetedTextFetch(input: TextRequest): typeof fetch {
  if (input.rateLimit?.protocol === "chatgpt-oauth") throw new Error("会员请求必须等待完整响应。");
  return (url, init) => metered(input, send => send(url, init), init?.signal ?? undefined);
}

export function runMemberVision(input: TextRequest, complete: (send: typeof fetch) => Promise<string>) {
  const rate = input.rateLimit;
  if (rate?.protocol !== "chatgpt-oauth" || rate.sourceId !== "chatgpt-web" ||
      rate.baseUrl !== CHATGPT_RESOURCE || rate.capability !== "visual_qc" || !input.outbound || !input.assertCurrent)
    throw new Error("会员看图需要已确认的连接、素材和授权。");
  return metered(input, complete);
}

async function metered<T>(input: TextRequest, run: (send: typeof fetch) => Promise<T>, signal?: AbortSignal) {
  const { projects, globalConfig, projectId, rateLimit: rate, outbound } = input;
  const scope = textOutboundScope([input.prompt], input.scope);
  if (rate?.capability === "visual_qc" && !scope.kinds.includes("image")) scope.kinds.push("image");
  const route = rate ? {
    source: rate.protocol === "chatgpt-oauth" ? "oauth" as const : "provider" as const,
    sourceId: rate.sourceId,
  } : outbound;
  if ((route && !globalConfig) || (input.approvalId && !outbound)) {
    throw new Error("缺少已确认的连接身份，请重新预览。");
  }
  const evidence = () => globalConfig && route && rate?.capability === "visual_qc"
    ? gptCatalogEvidence(globalConfig.getSnapshot(), { source: route.source, sourceId: route.sourceId,
        modelId: input.modelId }, "script", true) : null;
  const observed = evidence();
  const locked = globalConfig && route
    ? checkOutboundAccess(projects, globalConfig, projectId, route, scope, outbound)
    : null;
  const revision = locked?.revision ?? projects.withProjectDb(projectId, db =>
    assertOutboundRights(db, projectId, scope));
  const member = rate?.protocol === "chatgpt-oauth";
  const quote = member ? { quotedCents: 0 } : quotePaidAction({
    kind: "text",
    modelId: input.modelId,
    inputChars: input.prompt.length,
    maxOutputTokens: 4096,
  });
  const inputSha256 = createHash("sha256")
    .update(
      JSON.stringify({
        projectId: input.projectId,
        shotId: input.shotId ?? null,
        modelId: input.modelId,
        purpose: input.purpose,
        prompt: input.prompt,
        identity: input.identity ?? "",
      }),
    )
    .digest("hex");

  const entry = input.projects.withProjectDb(input.projectId, (db) =>
    authorizeAndReserveBudget(db, {
      projectId: input.projectId,
      shotId: input.shotId ?? null,
      kind: "text",
      quotedCents: quote.quotedCents,
      inputSha256,
      dispatchId: member ? "member_vision_" + randomUUID() : undefined,
      providerLabel: member ? "ChatGPT 套餐额度" : input.providerLabel,
      modelId: input.modelId,
      note: input.purpose,
      approvalId: input.approvalId,
    }),
  );

  const finish = trackPaidGeneration(input.projectId, entry.id);
  let dispatched = false;
  let release: (() => void) | null = null;
  try {
    if (rate) {
      release = await defaultProviderRateLimiter.acquire(
        `${rate.protocol}:${rate.sourceId}`,
        4,
        signal,
        {
          capability: rate.capability,
          globalLimit: resolveProviderGlobalConcurrencyLimit(rate.protocol, rate.baseUrl),
        },
      );
    }
    let closed = false;
    const sendOnce: typeof fetch = (url, init) => {
      if (closed || dispatched) throw new Error("该授权已使用或已关闭，禁止重复发送。");
      if (member && (String(url) !== CHATGPT_RESOURCE + "/responses" || init?.method !== "POST"))
        throw new Error("会员看图端点不匹配。");
      if (init?.signal?.aborted) throw new Error("任务已在发送前停止。");
      input.projects.withProjectDb(input.projectId, (db) =>
        markBudgetEntryDispatched(db, entry, null, () => {
          if (member) {
            const snap = globalConfig!.getSnapshot();
            const account = snap.oauthAccounts.find(a => a.providerId === "chatgpt-web");
            if (snap.routing.script?.source !== "oauth" || snap.routing.script.sourceId !== "chatgpt-web" ||
                snap.routing.script.modelId !== input.modelId || account?.status !== "connected" ||
                !account.models.includes(input.modelId) || account.catalog?.imageInputs?.[input.modelId] !== "declared")
              throw new Error("会员账号、模型或图片权限已变化，请重新确认。");
          }
          if (member && getProjectBudgetSummary(db, projectId).remainingCents === 0)
            throw new Error("作品预算已用尽，已停止会员请求。");
          if (locked && globalConfig) checkOutboundAccess(projects, globalConfig, projectId, locked, scope, locked);
          else assertOutboundRights(db, projectId, scope, revision);
          if (observed !== evidence()) throw Error("看图目录依据已变化，请重新确认。");
          input.assertCurrent?.();
        }),
      );
      dispatched = true;
      // Consent covers this exact endpoint alone; never follow redirects that could leak credentials.
      const send = rate
        ? defaultProviderRateLimiter.monitor(`${rate.protocol}:${rate.sourceId}`, rate.capability, input.fetcher)
        : input.fetcher;
      return send(url, { ...init, redirect: "error" });
    };
    let response: T;
    try { response = await run(sendOnce); } finally { closed = true; }
    if (!dispatched) throw new Error("请求未派发。");
    input.projects.withProjectDb(projectId, db => {
      if (member) {
        // The completed response proves consumption of the plan channel, not a USD invoice.
        const result = db.run(`UPDATE budget_ledger SET status='settled',settled_cents=NULL,
          note='ChatGPT 套餐看图已完成，用量以账号记录为准。',updated_at=?
          WHERE id=? AND status='reserved' AND dispatched_to_network=1 AND quoted_cents=0`, new Date().toISOString(), entry.id);
        if (Number(result.changes) !== 1) throw new Error("会员请求状态已变化，请核对用量。");
      } else settleBudgetEntry(db, entry.id, "unknown", { note: "请求已发送，实际费用需人工核账后方可重试相同请求" });
    });
    return response;
  } catch (error) {
    input.projects.withProjectDb(input.projectId, (db) =>
      dispatched
        ? settleBudgetEntry(db, entry.id, "unknown", { note: member ? "ChatGPT 套餐响应未确认，请核对账号用量，禁止自动重发。" : "请求已发出但结果或费用待核实（UNKNOWN）" })
        : releaseUnsentBudget(db, entry.id, "发送前已拦截，未产生远端请求"),
    );
    throw error;
  } finally {
    release?.();
    finish();
  }
}
