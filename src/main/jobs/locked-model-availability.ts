import { LEGACY_GROK, bindingProblem } from "../../shared/task-availability";
import type { GlobalConfigStore } from "../storage/global-store";
import { allowsProviderUse, CHATGPT_MEDIA_UNSUPPORTED } from "../../shared/types/provider";
import type { LockedProviderSnapshot } from "./job-persistence";

/** A saved binding is not proof that a model remains in its connection's current catalogue. */
export function lockedModelAvailability(config: GlobalConfigStore, locked: LockedProviderSnapshot, kind?: string, catalog?: ReturnType<GlobalConfigStore["getSnapshot"]>): string | null {
  const snapshot = catalog ?? config.getSnapshot();
  if (locked.source === "oauth") {
    if (locked.sourceId === "chatgpt-web" || locked.protocol === "oauth-chatgpt") return CHATGPT_MEDIA_UNSUPPORTED;
    return LEGACY_GROK;
  } else {
    const provider = snapshot.providers.find((item) => item.id === locked.sourceId);
    if (!provider || !provider.enabled || !provider.hasSecret || provider.protocol !== locked.protocol || provider.baseUrl !== locked.baseUrl) return "模型服务或授权已变更，请重新确认。";
    if (!allowsProviderUse(provider, kind, locked.modelId)) return "该 Google 连接仅供 Omni 视频生成，请重新选择模型。";
    if (kind === "image" || kind === "video" || kind === "speech" || !kind) return bindingProblem(snapshot, kind === "image" || kind === "video" ? kind : "tts", locked);
    if (!provider.catalogModels?.includes(locked.modelId) || !provider.models.includes(locked.modelId)) return "模型已不在当前服务目录中，请在模型中心重新选择。";
  }
  return null;
}
