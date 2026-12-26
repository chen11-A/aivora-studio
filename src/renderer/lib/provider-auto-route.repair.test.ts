import { expect, it } from "vitest";
import type { ModelRouting, ProviderConfigView } from "@shared/types/provider";
import { computeAutoFillRouting } from "./provider-auto-route";

const saved: ProviderConfigView = {
  id: "saved", name: "fixture", protocol: "gemini-official", baseUrl: "https://generativelanguage.googleapis.com",
  enabled: false, hasSecret: true, keyHint: null, lastTestOk: null, lastTestMessage: null, updatedAt: "2026-01-01",
  models: ["gemini-text", "gemini-image", "gemini-omni-1.2-flash", "gemini-tts"],
};
const current: ModelRouting = {
  script: { source: "oauth", sourceId: "chatgpt-web", modelId: "text-fixture" },
  image: null, video: null, tts: null,
};
it("never auto-assigns disabled repairs or Gemini without a key and leaves existing assignments intact", () => {
  for (const record of [saved, { ...saved, enabled: true, hasSecret: false }]) {
    const before = structuredClone(current);
    expect(computeAutoFillRouting(current, record)).toEqual({ next: before, filledCaps: [] });
    expect(current).toEqual(before);
  }
  const result = computeAutoFillRouting(current, { ...saved, enabled: true });
  expect(result.filledCaps).toEqual(["image", "video", "tts"]);
  expect(result.next.script).toEqual(current.script);
});

it("keeps keyless local Worker routing available only while it is enabled", () => {
  const worker: ProviderConfigView = {
    ...saved, protocol: "cosyvoice-worker", baseUrl: "http://127.0.0.1:9880", hasSecret: false, models: ["cosyvoice-2"],
  };
  expect(computeAutoFillRouting(current, worker).filledCaps).toEqual([]);
  // The unimplemented CosyVoice protocol cannot become a usable voice just by enabling it.
  expect(computeAutoFillRouting(current, { ...worker, enabled: true })).toEqual({ next: current, filledCaps: [] });
  const videoWorker: ProviderConfigView = { ...worker, protocol: "comfy-worker", models: ["wan-video"] };
  expect(computeAutoFillRouting(current, videoWorker)).toEqual({ next: current, filledCaps: [] });
  const suggestion = computeAutoFillRouting(current, { ...videoWorker, enabled: true });
  expect(suggestion.filledCaps).toEqual(["video"]);
  expect(suggestion.next.video).toEqual({ source: "provider", sourceId: worker.id, modelId: "wan-video" });
  expect(suggestion.next.tts).toBeNull();
});
