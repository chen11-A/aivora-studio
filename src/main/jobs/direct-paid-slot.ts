import { sha256FileSyncChunked } from "../storage/cas-file";
import type { GlobalConfigStore } from "../storage/global-store";
import { trackPaidGeneration } from "./in-flight-generation";
import { defaultProviderRateLimiter, resolveProviderGlobalConcurrencyLimit } from "./provider-rate-limiter";

/** Holds a shared provider slot and rejects changed credentials or files before dispatch. */
export async function acquireDirectPaidSlot(input: {
  projectId: string; ledgerId: string; globalConfig: GlobalConfigStore; sourceId: string; modelId: string;
  protocol: string; baseUrl: string; apiKey: string; secondaryKey: string | null;
  capability: "image" | "lipsync" | "sts"; files: string[]; assertCurrent: () => void;
}): Promise<() => void> {
  const hashes = input.files.map((file) => sha256FileSyncChunked(file));
  const finish = trackPaidGeneration(input.projectId, input.ledgerId);
  let release: (() => void) | null = null;
  try {
    release = await defaultProviderRateLimiter.acquire(`${input.protocol}:${input.sourceId}`, input.capability === "image" ? 4 : 2, undefined, { capability: input.capability, globalLimit: resolveProviderGlobalConcurrencyLimit(input.protocol, input.baseUrl) });
    const current = input.globalConfig.getProviderCredentials(input.sourceId);
    if (!current || !current.view.enabled || current.view.protocol !== input.protocol || current.view.baseUrl !== input.baseUrl || current.apiKey !== input.apiKey || current.secondaryKey !== input.secondaryKey || !current.view.models.includes(input.modelId)) throw new Error("服务、模型或授权已变化，请重新确认。");
    input.files.forEach((file, index) => { if (sha256FileSyncChunked(file) !== hashes[index]) throw new Error("请求素材已变化，请重新确认。"); });
    input.assertCurrent();
    return () => { release?.(); finish(); };
  } catch (error) { release?.(); finish(); throw error; }
}
