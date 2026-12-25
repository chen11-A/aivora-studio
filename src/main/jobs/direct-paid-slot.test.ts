import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { GlobalConfigStore } from "../storage/global-store";
import { acquireDirectPaidSlot } from "./direct-paid-slot";
import { defaultProviderRateLimiter } from "./provider-rate-limiter";

it("rejects replaced source bytes after waiting for a provider slot", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-direct-slot-"));
  const file = path.join(dir, "source.png");
  const key = "openai-image:direct-slot-test";
  const held: Array<() => void> = [];
  try {
    writeFileSync(file, "original");
    for (let i = 0; i < 4; i++) held.push(await defaultProviderRateLimiter.acquire(key, 4));
    const globalConfig = { getProviderCredentials: () => ({ view: { enabled: true, protocol: "openai-image", baseUrl: "https://example.test", models: ["model"] }, apiKey: "key", secondaryKey: null }) } as unknown as GlobalConfigStore;
    const waiting = acquireDirectPaidSlot({ projectId: "direct-slot-test", ledgerId: "entry", globalConfig, sourceId: "direct-slot-test", modelId: "model", protocol: "openai-image", baseUrl: "https://example.test", apiKey: "key", secondaryKey: null, capability: "image", files: [file], assertCurrent: () => undefined });
    writeFileSync(file, "replacement");
    held.pop()?.();
    await expect(waiting).rejects.toThrow("请求素材已变化");
  } finally {
    held.forEach((release) => release());
    rmSync(dir, { recursive: true, force: true });
  }
});
