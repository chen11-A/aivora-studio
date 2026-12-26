import { allowsProviderUse, GEMINI_OMNI_VIDEO_MODEL } from "@shared/types/provider";
import type {
  CapabilityKey,
  CustomProviderProtocol,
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

export function matchesGeminiCapability(cap: CapabilityKey, modelId: string): boolean {
  if (cap === "spatial3d" || cap === "lipsync" || cap === "sts") return false;
  const lower = modelId.toLowerCase();
  if (/lyria|music|transcribe|embed/.test(lower)) return false;
  const isImage = /image|banana|imagen/.test(lower);
  const isVideo = /omni|veo|video/.test(lower);
  const isTts = /tts/.test(lower);
  if (cap === "image") return isImage;
  if (cap === "video") return isVideo;
  if (cap === "tts") return isTts;
  return !isImage && !isVideo && !isTts;
}

export { supportsOAuthModel } from "@shared/oauth-model-routing";

export function supportsProviderModel(
  cap: CapabilityKey,
  proto: CustomProviderProtocol,
  modelId: string,
): boolean {
  if (cap === "spatial3d") {
    return proto === "fal-3d" || proto === "tripo-3d" || proto === "hunyuan-3d";
  }
  if (cap === "lipsync") {
    if (proto === "kling-video") return modelId === "kling-lip-sync";
    return proto === "lipsync-cloud" || proto === "lipsync-worker" || (proto === "comfy-worker" && /latentsync|musetalk/i.test(modelId));
  }
  if (cap === "sts") {
    return proto === "sts-elevenlabs" || proto === "sts-seedvc-worker";
  }
  if (
    proto === "fal-3d" ||
    proto === "tripo-3d" ||
    proto === "hunyuan-3d" ||
    proto === "lipsync-cloud" ||
    proto === "lipsync-worker" ||
    proto === "sts-elevenlabs" ||
    proto === "sts-seedvc-worker"
  ) {
    return false;
  }
  if (proto === "gemini-official") return matchesGeminiCapability(cap, modelId);
  if (cap === "script") return proto === "openai-chat";
  if (proto === "comfy-worker") {
    const lower = modelId.toLowerCase();
    const isVideo = /wan|ltx|svd|cogvideo|hunyuan|mochi|i2v|t2v|video/.test(lower);
    if (cap === "video") return isVideo;
    if (cap === "image") return !isVideo;
    return false;
  }
  if (cap === "image") return proto === "openai-image";
  if (cap === "video") return (proto === "kling-video" && !/lip[-_ ]?sync/i.test(modelId)) || proto === "seedance-video";
  return (
    proto === "openai-tts" ||
    proto === "fish-tts" ||
    proto === "elevenlabs-tts" ||
    proto === "cosyvoice-worker"
  );
}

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
  if (!snapshot || !binding) {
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
