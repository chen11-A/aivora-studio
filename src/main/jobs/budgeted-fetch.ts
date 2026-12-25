import { createHash } from "node:crypto";
import type { ProjectStore } from "../storage/project-store";
import { authorizeAndReserveBudget, markBudgetEntryDispatched, quotePaidAction, settleBudgetEntry } from "./budget-ledger";
import { trackPaidGeneration } from "./in-flight-generation";
import { defaultProviderRateLimiter, resolveProviderGlobalConcurrencyLimit } from "./provider-rate-limiter";

/** A paid request must reserve before sending, and an unverified charge stays on hold. */
export function budgetedTextFetch(input: {
  projects: ProjectStore; projectId: string; shotId?: string; modelId: string;
  providerLabel: string; purpose: string; prompt: string; identity?: string; fetcher: typeof fetch;
  rateLimit?: { protocol: string; sourceId: string; baseUrl: string; capability: string };
  approvalId?: string;
  assertCurrent?: () => void;
}): typeof fetch {
  return async (url, init) => {
    const quote = quotePaidAction({ kind: "text", modelId: input.modelId, inputChars: input.prompt.length, maxOutputTokens: 4096 });
    const entry = input.projects.withProjectDb(input.projectId, (db) => authorizeAndReserveBudget(db, {
      projectId: input.projectId, shotId: input.shotId ?? null, kind: "text", quotedCents: quote.quotedCents,
      inputSha256: createHash("sha256").update(JSON.stringify({ projectId: input.projectId, shotId: input.shotId ?? null, modelId: input.modelId, purpose: input.purpose, prompt: input.prompt, identity: input.identity ?? "" })).digest("hex"), providerLabel: input.providerLabel,
      modelId: input.modelId, note: input.purpose, approvalId: input.approvalId,
    }));
    const finish = trackPaidGeneration(input.projectId, entry.id);
    let dispatched = false;
    let release: (() => void) | null = null;
    try {
      if (input.rateLimit) {
        const rate = input.rateLimit;
        release = await defaultProviderRateLimiter.acquire(`${rate.protocol}:${rate.sourceId}`, 4, init?.signal ?? undefined, { capability: rate.capability, globalLimit: resolveProviderGlobalConcurrencyLimit(rate.protocol, rate.baseUrl) });
      }
      input.assertCurrent?.();
      input.projects.withProjectDb(input.projectId, (db) => markBudgetEntryDispatched(db, entry.id));
      dispatched = true;
      // Consent covers this endpoint alone, including for Gemini's custom credential header.
      const response = await input.fetcher(url, { ...init, redirect: "error" });
      input.projects.withProjectDb(input.projectId, (db) => settleBudgetEntry(db, entry.id, "unknown", { note: "请求已发送，实际费用需核账" }));
      return response;
    } catch (error) {
      input.projects.withProjectDb(input.projectId, (db) => settleBudgetEntry(db, entry.id, dispatched ? "unknown" : "failed", { note: "请求结果或费用待核实" }));
      throw error;
    } finally {
      release?.();
      finish();
    }
  };
}
