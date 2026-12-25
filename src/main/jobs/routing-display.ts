import type { CapabilityKey } from "../../shared/types/provider";
import type { GlobalConfigStore } from "../storage/global-store";

export function getConfiguredRoutingDisplay(globalConfig: GlobalConfigStore, kind: "image" | "video" | "speech"): { providerLabel: string; modelId: string } {
  const capability: CapabilityKey = kind === "speech" ? "tts" : kind === "video" ? "video" : "image";
  const snapshot = globalConfig.getSnapshot();
  const binding = snapshot.routing[capability];
  if (!binding) return { providerLabel: "未配置模型", modelId: "" };
  if (binding.source === "oauth") {
    const acc = snapshot.oauthAccounts.find((a) => a.providerId === binding.sourceId);
    return acc && acc.status === "connected" ? { providerLabel: acc.displayName, modelId: binding.modelId } : { providerLabel: "未配置模型", modelId: "" };
  }
  const provider = snapshot.providers.find((p) => p.id === binding.sourceId);
  return provider && provider.enabled && provider.hasSecret ? { providerLabel: provider.name, modelId: binding.modelId } : { providerLabel: "未配置模型", modelId: "" };
}
