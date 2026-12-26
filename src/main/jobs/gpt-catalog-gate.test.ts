import { expect, it } from "vitest";
import type { ModelCenterSnapshot } from "../../shared/types/provider";
import { gptCatalogEvidence } from "./gpt-catalog-gate";

const observed = "2025-01-01T00:00:00.000Z";
const image = { source: "provider", sourceId: "image-api", modelId: "gpt-image-1" } as const;
const member = { source: "oauth", sourceId: "chatgpt-web", modelId: "gpt-4o" } as const;

function snapshot() {
  return { vaultAvailable: true, providers: [{
    id: image.sourceId, enabled: true, hasSecret: true, protocol: "openai-image",
    baseUrl: "https://api.openai.com/v1", models: [image.modelId], catalogModels: [image.modelId],
    catalogCheckedAt: observed,
  }], oauthAccounts: [{ providerId: member.sourceId, status: "connected", models: [member.modelId],
    catalog: { fetchedAt: observed, imageInputs: { "gpt-4o": "declared" } } }] } as unknown as ModelCenterSnapshot;
}

it("keeps a confirmed model tied to its API directory observation", () => {
  const state = snapshot();
  const read = () => gptCatalogEvidence(state, image, "image");
  const stamp = read();
  expect(stamp).toBeTruthy();
  const provider = state.providers[0]!;
  provider.catalogCheckedAt = "2025-01-02T00:00:00.000Z";
  expect(read()).not.toEqual(stamp);
  provider.catalogCheckedAt = "2999-01-01T00:00:00.000Z";
  expect(read).toThrow();
  provider.catalogCheckedAt = observed;
  provider.catalogError = "unavailable";
  expect(read).toThrow();
  delete provider.catalogError;
  provider.catalogModels = [];
  expect(read).toThrow();
  state.providers = [];
  expect(read).toThrow();
});

it("does not substitute a membership for an API or infer image rights from text", () => {
  const state = snapshot();
  expect(gptCatalogEvidence(state, member, "script", true)).toBeTruthy();
  expect(() => gptCatalogEvidence(state, member, "image")).toThrow();
  state.oauthAccounts[0]!.catalog!.imageInputs = {};
  expect(() => gptCatalogEvidence(state, member, "script", true)).toThrow();
  expect(gptCatalogEvidence(state, member, "script")).toBeTruthy();
  state.oauthAccounts[0]!.status = "expired";
  expect(() => gptCatalogEvidence(state, member, "script")).toThrow();
});
