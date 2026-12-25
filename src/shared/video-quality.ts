import { GEMINI_OMNI_VIDEO_MODEL, type ModelCenterSnapshot, type RouteBinding } from "./types/provider";
import type { VideoQualityTier } from "./types/jobs";

export function isOmniVideo(protocol: string, modelId: string) {
  return protocol === "gemini-official" && modelId === GEMINI_OMNI_VIDEO_MODEL;
}

export function usesOmniVideo(center: ModelCenterSnapshot | null, override?: RouteBinding | null) {
  const binding = override ?? center?.routing.video;
  if (binding?.source !== "provider") return false;
  const provider = center?.providers.find((item) => item.id === binding.sourceId);
  return Boolean(provider && isOmniVideo(provider.protocol, binding.modelId));
}

/** A saved false is an explicit final selection. Only an unset Omni shot starts in draft. */
export function videoQuality(omni: boolean, saved?: boolean, requested?: VideoQualityTier): VideoQualityTier {
  return requested ?? ((saved ?? omni) ? "draft" : "final");
}

export function videoQualityLabel(omni: boolean, tier?: VideoQualityTier) {
  if (!tier) return "画质待确认";
  if (tier === "draft") return omni ? "草稿 360p" : "草稿";
  return omni ? "成片 720p" : "成片";
}
