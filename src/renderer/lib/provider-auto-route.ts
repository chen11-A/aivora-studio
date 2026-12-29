import { allowsProviderUse, GEMINI_OMNI_VIDEO_MODEL } from "@shared/types/provider";
import type {
  CapabilityKey,
  ModelCenterSnapshot,
  ModelRouting,
  ProviderConfigView,
  RouteBinding,
} from "@shared/types/provider";

export const CAPABILITY_LABELS: Record<CapabilityKey, string> = {
  script: "剧本拆镜",
  image: "生图定妆",
  video: "生成视频",
  tts: "人物配音",
  spatial3d: "3D 场景空间",
  lipsync: "口型同步",
  sts: "音色重铸 STS",
};

import { supportsProviderModel, taskAvailability } from "@shared/task-availability";
export { matchesGeminiCapability, supportsProviderModel } from "@shared/task-availability";
export { supportsOAuthModel } from "@shared/oauth-model-routing";

/**
 * Checks whether the currently routed direct video provider in Model Center natively accepts
 * `referenceVideoPath` (currently verified contract: `seedance-video`), preventing P0 preflight blocks
 * when the user routes video to Kling / Gemini Veo / Grok.
 */
export function inspectActiveVideoRefSupport(snapshot: ModelCenterSnapshot | null | undefined): {
  hasDirectVideoRoute: boolean;
  supportsDirectRefVideo: boolean;
  supportsFirstLast: boolean;
  providerLabel: string;
} {
  const binding = snapshot?.routing.video ?? null;
  if (!snapshot || !binding || !taskAvailability(snapshot, "video").available) {
    return {
      hasDirectVideoRoute: false,
      supportsDirectRefVideo: false, // No verified receiver for a video attachment.
      supportsFirstLast: true,
      providerLabel: "仅本地准备图片 · 网页能力另行核对",
    };
  }
  if (binding.source === "oauth") {
    const acc = snapshot.oauthAccounts.find((a) => a.providerId === binding.sourceId);
    return {
      hasDirectVideoRoute: false,
      supportsDirectRefVideo: false,
      supportsFirstLast: false,
      providerLabel: acc?.displayName ?? binding.sourceId,
    };
  }
  const prov = snapshot.providers.find((p) => p.id === binding.sourceId);
  if (!prov?.enabled || !prov.models.includes(binding.modelId) ||
      !allowsProviderUse(prov, "video", binding.modelId) ||
      !supportsProviderModel("video", prov.protocol, binding.modelId) ||
      (!prov.hasSecret && prov.protocol !== "comfy-worker")) {
    return {
      hasDirectVideoRoute: false, supportsDirectRefVideo: false, supportsFirstLast: false,
      providerLabel: "直连配置不可用，请重新选择视频模型或单独准备网页素材",
    };
  }
  const proto = prov.protocol;
  const isSeedance = proto === "seedance-video";
  const supportsDirectRefVideo = isSeedance || Boolean(proto === "comfy-worker" && prov?.workerCapabilities?.[binding.modelId]?.referenceVideo);
  const supportsFirstLast =
    isSeedance ||
    proto === "kling-video" ||
    (proto === "gemini-official" && binding.modelId === GEMINI_OMNI_VIDEO_MODEL);
  return {
    hasDirectVideoRoute: true,
    supportsDirectRefVideo,
    supportsFirstLast,
    providerLabel: prov ? `${prov.name} (${binding.modelId})` : binding.modelId,
  };
}

/**
 * Automatically fills any currently-unassigned (`null`) stage routes when a user saves a provider,
 * without overwriting stages that the user already configured manually.
 */
export function computeAutoFillRouting(
  current: ModelRouting,
  provider: ProviderConfigView,
): { next: ModelRouting; filledCaps: CapabilityKey[] } {
  const next: ModelRouting = { ...current };
  const filledCaps: CapabilityKey[] = [];
  // Match the connection checks in routeOptionsFor without excluding keyless local workers.
  if (!provider.enabled || (!provider.hasSecret && provider.protocol === "gemini-official")) return { next, filledCaps };
  const caps: CapabilityKey[] = ["script", "image", "video", "tts", "spatial3d", "lipsync", "sts"];

  for (const cap of caps) {
    if (next[cap]) continue;
    if (cap === "lipsync" && provider.protocol === "kling-video") continue; // Explicit paid routing only.
    const matchedModel = provider.models.find((m) =>
      allowsProviderUse(provider, cap, m) && supportsProviderModel(cap, provider.protocol, m),
    );
    if (matchedModel) {
      const binding: RouteBinding = {
        source: "provider",
        sourceId: provider.id,
        modelId: matchedModel,
      };
      next[cap] = binding;
      filledCaps.push(cap);
    }
  }
  return { next, filledCaps };
}
