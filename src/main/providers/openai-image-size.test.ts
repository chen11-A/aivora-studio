import { expect, it } from "vitest";
import { OPENAI_API_BASE, projectImageSize } from "../../shared/openai-catalog";
import { runOpenAiImageGeneration } from "./openai-compat-adapter";
import { quotePaidAction } from "../jobs/budget-pricing";

const modelId = "gpt-image-2.5-flare";

it.each(["9:16", "16:9"] as const)("requests the exact %s canvas for an official Flare image", async (aspectRatio) => {
  const requests: unknown[] = [];
  await expect(runOpenAiImageGeneration({
    baseUrl: OPENAI_API_BASE, apiKey: "fixture", modelId, aspectRatio, projectDir: ".", prompt: "empty aisle",
  }, async (url, init) => {
    requests.push({ url, body: JSON.parse(String(init?.body)) });
    return new Response("fixture stops before saving", { status: 400 });
  })).rejects.toThrow();
  const size = aspectRatio === "9:16" ? "864x1536" : "1536x864";
  expect(requests).toEqual([{ url: OPENAI_API_BASE + "/images/generations", body: { size, n: 1, model: modelId, prompt: "empty aisle" } }]);
});

it("preserves compatible endpoints and legacy sizes, and labels a local allowance separately", () => {
  expect(projectImageSize("https://provider.invalid/v1", modelId, "9:16")).toBe("1024x1536");
  expect(projectImageSize(OPENAI_API_BASE, "gpt-image-1", "9:16")).toBe("1024x1536");
  expect(projectImageSize(OPENAI_API_BASE, "dall-e-3", "16:9")).toBe("1792x1024");
  const quote = quotePaidAction({ kind: "image", modelId });
  expect(quote).toMatchObject({ pricingBasis: "estimated_unit", quotedCents: 20 });
  expect(quote.summary).toContain("可能超过");
  expect(quotePaidAction({ kind: "image", modelId: "gpt-image-1" }).quotedCents).toBe(5);
});
