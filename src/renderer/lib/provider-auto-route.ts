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
};

export function matchesGeminiCapability(cap: CapabilityKey, modelId: string): boolean {
  if (cap === "spatial3d") return false;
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

export function supportsOAuthModel(
  cap: CapabilityKey,
  providerId: string,
  modelId: string,
): boolean {
  if (cap === "spatial3d") return false;
  const lower = modelId.toLowerCase();
  const isVideo = /video|sora/.test(lower);
  const isImage = /image|dall|flux/.test(lower);
  if (cap === "script") return !isVideo && !isImage;
  if (cap === "image") return isImage;
  if (cap === "video") return providerId === "grok-web" && isVideo;
  return false;
}

export function supportsProviderModel(
  cap: CapabilityKey,
  proto: CustomProviderProtocol,
  modelId: string,
): boolean {
  if (cap === "spatial3d") {
    if (proto === "fal-3d" || proto === "tripo-3d" || proto === "hunyuan-3d") return true;
    if (proto === "comfy-worker") {
      return /depth|3d|trellis|tripo|hunyuan3d|splat|moge/i.test(modelId);
    }
    return false;
  }
  if (proto === "fal-3d" || proto === "tripo-3d" || proto === "hunyuan-3d") return false;
  if (proto === "gemini-official") return matchesGeminiCapability(cap, modelId);
  if (cap === "script") return proto === "openai-chat";
  if (proto === "comfy-worker") {
    const lower = modelId.toLowerCase();
    if (/depth|trellis|tripo|hunyuan3d|splat|moge/.test(lower)) return false;
    const isVideo = /wan|ltx|svd|cogvideo|hunyuan|mochi|i2v|t2v|video/.test(lower);
    if (cap === "video") return isVideo;
    if (cap === "image") return !isVideo;
    return false;
  }
  if (cap === "image") return proto === "openai-image";
  if (cap === "video") return proto === "kling-video" || proto === "seedance-video";
  return proto === "openai-tts";
}

/**
 * Checks whether the currently routed direct video provider in Model Center natively accepts
 * `referenceVideoPath` (`seedance-video` or `comfy-worker`), preventing P0 preflight blocks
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
      supportsDirectRefVideo: true, // No conflicting direct provider; safe to bind for external packs / future Seedance
      supportsFirstLast: true,
      providerLabel: "网页外采 / 未指定直连视频模型",
    };
  }
  if (binding.source === "oauth") {
    const acc = snapshot.oauthAccounts.find((a) => a.providerId === binding.sourceId);
    return {
      hasDirectVideoRoute: true,
      supportsDirectRefVideo: false,
      supportsFirstLast: false,
      providerLabel: acc?.displayName ?? binding.sourceId,
    };
  }
  const prov = snapshot.providers.find((p) => p.id === binding.sourceId);
  const proto = prov?.protocol;
  const supportsDirectRefVideo =
    proto === "seedance-video" ||
    proto === "comfy-worker" ||
    /seedance/i.test(binding.modelId);
  const supportsFirstLast =
    supportsDirectRefVideo ||
    proto === "kling-video" ||
    proto === "gemini-official" ||
    /kling/i.test(binding.modelId);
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
  const caps: CapabilityKey[] = ["script", "image", "video", "tts", "spatial3d"];

  for (const cap of caps) {
    if (next[cap]) continue;
    const matchedModel = provider.models.find((m) =>
      supportsProviderModel(cap, provider.protocol, m),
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
