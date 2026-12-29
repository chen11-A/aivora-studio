import { describe, expect, it } from "vitest";
import { ModelCenterSnapshotSchema } from "@shared/types/provider";
import { inspectActiveVideoRefSupport as inspect } from "./provider-auto-route";

function snapshot(protocol: string, modelId: string, enabled = true) {
  return ModelCenterSnapshotSchema.parse({
    vaultAvailable: true, oauthAccounts: [],
    routing: { video: { source: "provider", sourceId: "p", modelId } },
    providers: [{
      id: "p", name: "example", protocol, enabled, models: [modelId], catalogModels: [modelId],
      baseUrl: protocol === "gemini-official" ? "https://generativelanguage.googleapis.com" : "https://provider.test",
      hasSecret: true, keyHint: null, lastTestOk: null, lastTestMessage: null, updatedAt: "2026-12-27",
    }],
  });
}

describe("spatial input eligibility", () => {
  it("avoids switching a manual Flow shot to reference video", () => {
    expect(inspect(null).supportsDirectRefVideo).toBe(false);
  });
  it("does not infer reference support from the name", () => {
    expect(inspect(snapshot("comfy-worker", "seedance-video")).supportsDirectRefVideo).toBe(false);
  });
  it("rejects unavailable providers but retains an active Seedance route", () => {
    expect(inspect(snapshot("seedance-video", "s", false)).supportsDirectRefVideo).toBe(false);
    const ready = snapshot("seedance-video", "s");
    expect(inspect(ready)).toMatchObject({ hasDirectVideoRoute: true, supportsDirectRefVideo: true });
    expect(inspect({ ...ready, vaultAvailable: false }).hasDirectVideoRoute).toBe(false);
    ready.providers[0]!.catalogModels = [];
    expect(inspect(ready)).toMatchObject({ hasDirectVideoRoute: false, supportsDirectRefVideo: false });
  });
  it("offers paired images without promising a video for Omni", () => {
    expect(inspect(snapshot("gemini-official", "gemini-omni-1.2-flash"))).toMatchObject({
      hasDirectVideoRoute: true, supportsFirstLast: true, supportsDirectRefVideo: false,
    });
  });
});
