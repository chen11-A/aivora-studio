import { allowsProviderUse, type CapabilityKey, type CustomProviderProtocol, type ModelCenterSnapshot, type RouteBinding } from "./types/provider";
import { supportsOAuthModel } from "./oauth-model-routing";
import { supportsXaiModel, isXaiApiBase } from "./xai-api";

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



export function supportsProviderModel(
  cap: CapabilityKey,
  proto: CustomProviderProtocol,
  modelId: string,
): boolean {
  if (proto === "xai-official") return supportsXaiModel(cap, modelId);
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
    proto === "elevenlabs-tts"
  );
}


export const LEGACY_GROK = "Grok 官方登录待核准，旧连接仅供查询已受理任务或退出。可另配 xAI API。";

export function bindingProblem(snapshot: ModelCenterSnapshot, cap: CapabilityKey, binding: RouteBinding): string | null {
  const { source, sourceId, modelId } = binding;
  if (source === "oauth" && sourceId === "grok-web") return LEGACY_GROK;
  if (!snapshot.vaultAvailable) return "本机安全凭据库不可用";
  if (source === "oauth") {
    const account = snapshot.oauthAccounts.find(a => a.providerId === sourceId);
    if (account?.status !== "connected") return "需要重新登录";
    if (!account.catalog || !account.models.includes(modelId)) return "账号目录未确认该模型，请刷新";
    return supportsOAuthModel(cap, sourceId, modelId) ? null : "该账号不支持此任务";
  }
  const p = snapshot.providers.find(item => item.id === sourceId);
  if (!p?.enabled) return "服务已移除或停用";
  if (!p.hasSecret) return "请先保存此连接的密钥";
  if (cap === "tts" && p.protocol === "cosyvoice-worker") return "CosyVoice 暂未接通。";
  if (cap === "tts" && ["fish-tts", "elevenlabs-tts"].includes(p.protocol) && !p.voiceIds?.length)
    return "配音服务尚无已核对的音色目录，请刷新。";
  if (p.protocol === "xai-official" && !isXaiApiBase(p.baseUrl)) return "需要官方 xAI API 地址";
  if (!p.models.includes(modelId) || !p.catalogModels?.includes(modelId)) return "模型待核，请刷新服务目录后重选";
  if (!allowsProviderUse(p, cap, modelId) || !supportsProviderModel(cap, p.protocol, modelId)) return "当前协议或用途不支持此任务";
  return null;
}

export function taskAvailability(snapshot: ModelCenterSnapshot | null | undefined, cap: CapabilityKey) {
  const binding = snapshot?.routing[cap];
  const reason = snapshot && binding ? bindingProblem(snapshot, cap, binding) : "尚未分配此任务";
  return { available: !reason, reason: reason ?? "当前目录可选，实际生成需另行确认" };
}
