// Only the OpenAI endpoint mixes all of these API families in one directory.
// Compatible providers keep their own IDs. A format match never grants spending authority.
export const OPENAI_API_BASE = "https://api.openai.com/v1";

export function isOpenAiProject(protocol: string, baseUrl: string): boolean {
  return typeof baseUrl === "string" && ["openai-chat", "openai-image", "openai-tts"].includes(protocol) &&
    baseUrl.trim().replace(/\/+$/, "") === OPENAI_API_BASE;
}

export function matchesOpenAiEndpoint(protocol: string, baseUrl: string, id: string): boolean {
  if (!isOpenAiProject(protocol, baseUrl)) return true;
  if (protocol === "openai-image") return /^(?:gpt-image-|chatgpt-image-)[a-z\d.-]+$/i.test(id);
  if (protocol === "openai-tts") return /^(tts-1(-hd)?|gpt-4o-mini-tts)(-\d{4}(-\d{2}-\d{2})?)?$/i.test(id);
  // Chat Completions only. Exclude media, tools and Responses-only specialties.
  return /^(?:ft:)?(?:gpt-[\d]|chatgpt-4o|o[1-9](?:-|$))/i.test(id) &&
    !/image|audio|speech|voice|tts|transcri|realtime|embed|moderation|search|research|codex|computer|(?:^|-)pro(?:-|$)/i.test(id);
}

export function directoryForEndpoint(protocol: string, baseUrl: string, ids: string[]) {
  const models = ids.filter(id => matchesOpenAiEndpoint(protocol, baseUrl, id));
  const message = !models.length ? "目录中没有与当前用途匹配的模型，请核对项目权限和接口类型。" :
    "项目目录返回 " + ids.length + " 项，当前用途可选 " + models.length + " 项。具体权限和费用以执行时为准。";
  return { ok: models.length > 0, models, message };
}

/** Local planning allowance, never a provider-enforced limit or a receipt. */
export const FLARE_IMAGE_ALLOWANCE_CENTS = 20;
export const isFlareImage = (id: string) => /^gpt-image-2\.[56]-flare(?:-\d{4}-\d{2}-\d{2})?$/i.test(id);

export function projectImageSize(baseUrl: string, modelId: string, aspect: string) {
  const portrait = aspect === "9:16";
  if (isOpenAiProject("openai-image", baseUrl) && isFlareImage(modelId)) {
    return portrait ? "864x1536" : "1536x864";
  }
  if (/dall-e-3/i.test(modelId)) return portrait ? "1024x1792" : "1792x1024";
  return portrait ? "1024x1536" : "1536x1024";
}
