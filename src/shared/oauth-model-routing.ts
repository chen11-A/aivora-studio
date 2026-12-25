import type {
  CapabilityKey,
  ModelRouting,
  OAuthProviderId,
} from "./types/provider";

export function supportsOAuthModel(
  cap: CapabilityKey,
  providerId: string,
  modelId: string,
): boolean {
  if (cap === "spatial3d" || cap === "lipsync" || cap === "sts") return false;
  const lower = modelId.toLowerCase();
  const isVideo = /video|sora/.test(lower);
  const isImage = /image|dall|flux/.test(lower);
  if (cap === "script") return !isVideo && !isImage;
  if (cap === "image") return isImage;
  if (cap === "video") return providerId === "grok-web" && isVideo;
  return false;
}

/**
 * Auto-fills any currently unassigned (`null`) capability route when an OAuth account
 * connects or updates its available model list, never overwriting existing bindings.
 */
export function computeAutoFillOAuthRouting(
  current: ModelRouting,
  providerId: OAuthProviderId,
  models: string[],
): { next: ModelRouting; filledCaps: CapabilityKey[] } {
  const next: ModelRouting = { ...current };
  const filledCaps: CapabilityKey[] = [];
  const caps: CapabilityKey[] = ["script", "image", "video"];

  for (const cap of caps) {
    if (next[cap]) continue;
    const matched = models.find((m) => supportsOAuthModel(cap, providerId, m));
    if (matched) {
      next[cap] = {
        source: "oauth",
        sourceId: providerId,
        modelId: matched,
      };
      filledCaps.push(cap);
    }
  }
  return { next, filledCaps };
}
