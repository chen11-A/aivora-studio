import { expect, it } from "vitest";
import { computeAutoFillRouting, supportsProviderModel } from "./provider-auto-route";

it("only routes the dedicated Kling lip model after manual selection", () => {
  expect(supportsProviderModel("lipsync", "kling-video", "kling-v4")).toBe(false);
  expect(supportsProviderModel("lipsync", "kling-video", "kling-lip-sync")).toBe(true);
  expect(supportsProviderModel("video", "kling-video", "kling-lip-sync")).toBe(false);
  const routes = computeAutoFillRouting({ script: null, video: null, image: null, tts: null, lipsync: null }, {
    id: "k", name: "Kling", protocol: "kling-video", models: ["kling-lip-sync", "kling-v2-master"],
    hasSecret: true, enabled: true, baseUrl: "https://example.invalid", updatedAt: "2026-01-01",
    lastTestOk: null, lastTestMessage: null, keyHint: null,
  });
  expect(routes.next.video?.modelId).toBe("kling-v2-master");
  expect(routes.next.lipsync).toBeNull();
});
