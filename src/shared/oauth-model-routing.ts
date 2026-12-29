import { isChatGptScriptModel, type CapabilityKey, type OAuthProviderId, type ModelRouting } from "./types/provider";

export function supportsOAuthModel(
  cap: CapabilityKey,
  providerId: string,
  modelId: string,
): boolean {
  if (providerId === "chatgpt-web") return cap === "script" && isChatGptScriptModel(modelId);
  if (providerId !== "grok-web" || !modelId.trim() || /whisper|tts|audio|voice|embed|transcri|realtime|moderation/i.test(modelId)) return false;
  const lower = modelId.toLowerCase();
  const isVideo = /video|sora/.test(lower);
  const isImage = /image|dall|flux/.test(lower);
  if (cap === "script") return !isVideo && !isImage;
  if (cap === "image") return isImage && !isVideo;
  if (cap === "video") return providerId === "grok-web" && isVideo;
  return false;
}

/** Derive suggestions only from models confirmed by a connected account or supplied by the user. */
export function computeAutoFillOAuthRouting(current: ModelRouting, providerId: OAuthProviderId, models: string[]) {
  const next = { ...current };
  const filledCaps: CapabilityKey[] = [];
  for (const cap of ["script", "image", "video"] as const) {
    if (current[cap]) continue;
    const modelId = models.find(id => supportsOAuthModel(cap, providerId, id));
    if (!modelId) continue;
    next[cap] = { source: "oauth", sourceId: providerId, modelId };
    filledCaps.push(cap);
  }
  return { next, filledCaps };
}
