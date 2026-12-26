import { createHash } from "node:crypto";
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
export function budgetedTextFetch(input: {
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
}): typeof fetch {
  return async (url, init) => {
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
    const locked = globalConfig && route
      ? checkOutboundAccess(projects, globalConfig, projectId, route, scope, outbound)
      : null;
    const revision = locked?.revision ?? projects.withProjectDb(projectId, db =>
      assertOutboundRights(db, projectId, scope));
    const quote = quotePaidAction({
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
        providerLabel: input.providerLabel,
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
          init?.signal ?? undefined,
          {
            capability: rate.capability,
            globalLimit: resolveProviderGlobalConcurrencyLimit(rate.protocol, rate.baseUrl),
          },
        );
      }
      if (init?.signal?.aborted) throw new Error("任务已在发送前停止。");
      input.projects.withProjectDb(input.projectId, (db) =>
        markBudgetEntryDispatched(db, entry, null, () => {
          if (locked && globalConfig) checkOutboundAccess(projects, globalConfig, projectId, locked, scope, locked);
          else assertOutboundRights(db, projectId, scope, revision);
          input.assertCurrent?.();
        }),
      );
      dispatched = true;
      // Consent covers this exact endpoint alone; never follow redirects that could leak credentials.
      const send = rate
        ? defaultProviderRateLimiter.monitor(`${rate.protocol}:${rate.sourceId}`, rate.capability, input.fetcher)
        : input.fetcher;
      const response = await send(url, { ...init, redirect: "error" });
      input.projects.withProjectDb(input.projectId, (db) =>
        settleBudgetEntry(db, entry.id, "unknown", {
          note: "请求已发送，实际费用需人工核账后方可重试相同请求",
        }),
      );
      return response;
    } catch (error) {
      input.projects.withProjectDb(input.projectId, (db) =>
        dispatched
          ? settleBudgetEntry(db, entry.id, "unknown", { note: "请求已发出但结果或费用待核实（UNKNOWN）" })
          : releaseUnsentBudget(db, entry.id, "发送前已拦截，未产生远端请求"),
      );
      throw error;
    } finally {
      release?.();
      finish();
    }
  };
}
