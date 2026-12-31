import { describe, expect, it } from "vitest";
import { RuntimeStore } from "./runtime-store";
import type { PreparedRequest, ProviderName } from "./contracts";

// Only exercise the local accounting boundary. No transport, provider secret or network.
function createLedger() {
  const store = new RuntimeStore(":memory:");
  store.setPolicy({ grantOnlyMode: false });
  function prepare(provider: "openai" | "google", id: string, billingScope = "unverified") {
    const scope = {
      provider, billingScope, remoteProjectId: provider === "openai" ? "proj_local" : "unverified",
      accountId: id, credentialRevision: "one", modelVersion: "001",
      apiVersion: provider === "openai" ? "v1" as const : "v1beta" as const,
      model: provider === "openai" ? "gpt-4.1-mini" : "gemini-omni-1.2-flash",
    };
    store.saveAccount({ scope, label: id, fundingTier: "tier3_unverified", grantCeilingMicrosUsd: 0, keyCipher: "unused", models: [] });
    const req: PreparedRequest = {
      id, task: provider === "openai" ? "vision" : "video", scope,
      target: { projectId: "local", targetId: "shot18", revision: "167" }, attemptId: id, body: "{}",
    };
    return req;
  }
  function reserve(req: PreparedRequest) {
    const task = req.task === "vision" ? "vision" : "video";
    const auth = store.authorizeRequest(req, task, { durationSec: 5, referenceImageCount: 2 },
      { singleRequestOverrideId: req.id });
    store.ledger.reserve(req, auth.credit);
    return auth.credit.boundMicrosUsd;
  }
  return { store, prepare, reserve };
}

describe("Explicit paid requests to independent providers", () => {
  it("keeps the OpenAI bound after review without charging the separately approved Google request for it", () => {
    const { store, prepare, reserve } = createLedger();
    try {
      const vision = prepare("openai", "review");
      const video = prepare("google", "video");
      const first = reserve(vision);
      expect(() => reserve(video)).toThrow(/未核销/);
      store.ledger.finish(vision.id, "candidate", "response1");
      expect(() => reserve(prepare("openai","different-account"))).toThrow(/未核销/);
      expect(() => store.authorizeRequest(video, "video")).toThrow(/逐笔/);
      const second = reserve(video);
      expect(store.ledger.scopeUsage("unverified")).toEqual({ heldMicrosUsd: first + second, settledMicrosUsd: 0 });
      expect(store.ledger.displayUsage("review").heldMicrosUsd).toBe(first);
      expect(store.ledger.displayUsage("video").heldMicrosUsd).toBe(second);
      expect(store.ledger.displayUsage().heldMicrosUsd).toBe(first + second);
      expect(() => reserve(video)).toThrow(/重复/);
    } finally { store.close(); }
  });

  it.each(["uncertain","stale","no-id","shared","legacy"] as const)("keeps %s holds blocking", (scenario) => {
    const { store, prepare, reserve } = createLedger();
    try {
      const scope = scenario === "shared" ? "shared-user-scope" : "unverified";
      const req = prepare("openai", "first", scope);
      reserve(req);
      store.ledger.finish(req.id, scenario === "uncertain" || scenario === "stale" ? scenario : "candidate",
        scenario === "no-id" ? null : "receipt");
      if (scenario === "legacy")
        store.ledger.database.exec("UPDATE provider_dispatch SET paid_provider=NULL");
      expect(() => reserve(prepare("google", "second", scope))).toThrow(/未核销/);
      expect(store.ledger.find("second")).toBeUndefined();
    } finally { store.close(); }
  });
  it("does not attribute an account to a caller-selected provider", () => {
    const { store, prepare, reserve } = createLedger();
    try {
      const req = prepare("openai", "first");
      const mismatched = { ...req, scope: { ...req.scope, provider: "google" as ProviderName, model: "gemini-omni-1.2-flash" }, task: "video" as const };
      expect(() => reserve(mismatched)).toThrow(/供应商/);
      expect(store.ledger.find("first")).toBeUndefined();
    } finally { store.close(); }
  });
});
