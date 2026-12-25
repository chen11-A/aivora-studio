import { expect, it, vi } from "vitest";
import { assertSeedVcCapability, probeSeedVcCapabilities } from "./seed-vc-capabilities";

it("requires the exact AIVORA extension and binds its short-lived declaration to endpoint, credential and model", async () => {
  const input = { baseUrl: "https://worker.test/", apiKey: "secret", modelId: "seed" };
  const fetcher: typeof fetch = async (url, init) => {
    expect(String(url)).toBe("https://worker.test/health");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer secret");
    expect(init?.redirect).toBe("error");
    return Response.json({ aivora_sts_capabilities: { version: "aivora-sts-capabilities-v1", models: [{ id: "seed", endpoint: "/v1/voice-swap", inputs: ["model_id", "source_wav_base64", "ref_wav_base64"] }] } });
  };
  const proof = await probeSeedVcCapabilities(input, fetcher);
  expect(() => assertSeedVcCapability(proof, input)).not.toThrow();
  for (const changed of [{ ...input, baseUrl: "https://other.test" }, { ...input, apiKey: "other" }, { ...input, modelId: "other" }]) expect(() => assertSeedVcCapability(proof, changed)).toThrow();
  vi.useFakeTimers();
  try { vi.setSystemTime(proof.expiresAt); expect(() => assertSeedVcCapability(proof, input)).toThrow(/过期/); }
  finally { vi.useRealTimers(); }
});

it("rejects plain health, wrong version, missing inputs and HTTP failure", async () => {
  const input = { baseUrl: "https://worker.test", apiKey: "", modelId: "seed" };
  for (const body of [{ status: "ok" }, { aivora_sts_capabilities: { version: "v0", models: [] } }, { aivora_sts_capabilities: { version: "aivora-sts-capabilities-v1", models: [{ id: "seed", endpoint: "/v1/voice-swap", inputs: ["model_id"] }] } }]) {
    await expect(probeSeedVcCapabilities(input, async () => Response.json(body))).rejects.toThrow(/未声明/);
  }
  await expect(probeSeedVcCapabilities(input, async () => new Response("", { status: 503 }))).rejects.toThrow(/检查失败/);
});
