import { describe, expect, it } from "vitest";
import type { ModelCenterSnapshot } from "@shared/types/provider";
import { inspectActiveVideoRefSupport as inspect } from "./provider-auto-route";

function snapshot(protocol: string, modelId: string, enabled = true) {
  return {
    routing: { video: { source: "provider", sourceId: "p", modelId } },
    providers: [{ id: "p", name: "example", protocol, enabled, models: [modelId], hasSecret: true }],
  } as unknown as ModelCenterSnapshot;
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
    expect(inspect(snapshot("seedance-video", "s")).supportsDirectRefVideo).toBe(true);
  });
  it("offers paired images without promising a video for Omni", () => {
    expect(inspect(snapshot("gemini-official", "gemini-omni-1.2-flash"))).toMatchObject({
      supportsFirstLast: true, supportsDirectRefVideo: false,
    });
  });
});
