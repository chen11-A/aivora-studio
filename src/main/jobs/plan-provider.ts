import type { Shot } from "../../shared/types/domain";
import { GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";
import { GROK_API } from "../auth/grok-oauth";
import type { GlobalConfigStore } from "../storage/global-store";
import type { LockedProviderSnapshot } from "./job-persistence";

export function selectPlanProvider(
  globalConfig: GlobalConfigStore, shot: Shot | null | undefined, capability: "image" | "video" | "tts", flowExportOnly: boolean, hasReference: boolean,
) {
  // Flow uses Omni's input compiler without a provider or a dispatchable snapshot.
  if (flowExportOnly) {
    if (!shot || capability !== "video") throw new Error("Flow 只支持导出单镜视频计划");
    return {
      binding: null, providerLabel: "Google Flow 网页", protocol: "gemini-official",
      modelId: GEMINI_OMNI_VIDEO_MODEL, lockedSnap: null, blockingReason: null,
    };
  }
  const snapshot = globalConfig.getSnapshot();
  const shotOverride = shot?.modelOverride?.[capability] ?? null;
  const binding = shotOverride ?? snapshot.routing[capability];

  let providerLabel = "未配置模型";
  let protocol = "none";
  let modelId = "";
  let lockedSnap: LockedProviderSnapshot | null = null;
  let blockingReason: string | null = null;

  if (!binding) {
    blockingReason = `请先在「模型中心」为「${capability === "image" ? "生图定妆" : capability === "video" ? "生成视频" : "人物配音"}」指定默认模型。`;
  } else if (binding.source === "oauth") {
    const acc = snapshot.oauthAccounts.find((a) => a.providerId === binding.sourceId);
    if (!acc || acc.status !== "connected") {
      blockingReason = "所选官方账号尚未登录或登录已过期，请前往「模型中心」重新授权。";
    } else {
      providerLabel = acc.displayName;
      protocol = acc.providerId === "grok-web" ? "oauth-grok" : "oauth-chatgpt";
      modelId = binding.modelId;
      lockedSnap = {
        source: "oauth",
        sourceId: acc.providerId,
        providerLabel: acc.displayName,
        protocol: acc.providerId === "grok-web" ? "oauth-grok" : "oauth-chatgpt",
        baseUrl: acc.providerId === "grok-web" ? GROK_API : "https://api.openai.com/v1",
        modelId,
      };
    }
  } else {
    const provider = snapshot.providers.find((p) => p.id === binding.sourceId);
    if (!provider || !provider.enabled || !provider.hasSecret) {
      if (provider) {
        providerLabel = provider.name;
        protocol = provider.protocol;
        modelId = binding.modelId;
      }
      blockingReason = "所选厂家未启用或尚未保存 API 密钥/令牌，请前往「模型中心」检查。";
    } else {
      providerLabel = provider.name;
      protocol = provider.protocol;
      modelId = binding.modelId;
      lockedSnap = {
        source: "provider",
        sourceId: provider.id,
        providerLabel: provider.name,
        protocol: provider.protocol,
        baseUrl: provider.baseUrl,
        modelId,
        klingMode: hasReference ? "image2video" : "text2video",
      };
    }
  }
  return { binding, providerLabel, protocol, modelId, lockedSnap, blockingReason };
}
