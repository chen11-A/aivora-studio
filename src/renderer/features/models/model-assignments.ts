import {
  allowsProviderUse,
  type CapabilityKey,
  type ModelCenterSnapshot,
  type ProviderConfigView,
  type RouteBinding,
} from "@shared/types/provider";
import { supportsOAuthModel, supportsProviderModel } from "../../lib/provider-auto-route";

export const TASKS: Array<{ key: CapabilityKey; label: string; fallback: string }> = [
  { key: "script", label: "创作助手与拆镜", fallback: "本地规则拆镜" },
  { key: "video", label: "生成视频", fallback: "导入已有视频" },
  { key: "image", label: "生成图片", fallback: "导入已有图片" },
  { key: "tts", label: "人物配音", fallback: "保留原声或导入音频" },
  { key: "spatial3d", label: "云端生成 3D 模型", fallback: "只用本地沙盘与导入" },
  { key: "lipsync", label: "口型同步", fallback: "关闭口型同步" },
  { key: "sts", label: "音色重铸", fallback: "保留原音色" },
];

export function canAssign(provider: ProviderConfigView, task: CapabilityKey, model: string) {
  return allowsProviderUse(provider, task, model) &&
    supportsProviderModel(task, provider.protocol, model);
}

export function routeId(route: RouteBinding | null | undefined) {
  return route ? JSON.stringify([route.source, route.sourceId, route.modelId]) : "";
}

export function routeOptionsFor(snapshot: ModelCenterSnapshot, task: CapabilityKey) {
  const options: { value: string; label: string; binding: RouteBinding }[] = [];
  function add(binding: RouteBinding, label: string) {
    options.push({ value: routeId(binding), label, binding });
  }
  for (const account of snapshot.oauthAccounts) {
    if (!snapshot.vaultAvailable || account.status !== "connected") continue;
    for (const modelId of account.models) {
      if (!supportsOAuthModel(task, account.providerId, modelId)) continue;
      add({ source: "oauth", sourceId: account.providerId, modelId },
        `${account.displayName} · ${account.catalog?.names[modelId] || modelId}`);
    }
  }
  for (const p of snapshot.providers) {
    if (!p.enabled || (p.hasSecret && !snapshot.vaultAvailable) || (!p.hasSecret && p.protocol === "gemini-official")) continue;
    for (const modelId of p.models) {
      if (canAssign(p, task, modelId)) add({ source: "provider", sourceId: p.id, modelId }, `${p.name} · ${modelId}`);
    }
  }
  return options;
}

export function describeRoute(snapshot: ModelCenterSnapshot, task: CapabilityKey) {
  const route = snapshot.routing[task];
  if (!route) return null;
  const { sourceId, modelId } = route;
  if (route.source === "oauth") {
    const account = snapshot.oauthAccounts.find((item) => item.providerId === sourceId);
    const problem = !snapshot.vaultAvailable ? "安全凭据库不可用"
      : !account || account.status !== "connected" ? "需要重新登录"
      : !supportsOAuthModel(task, sourceId, modelId) ? "该登录方式不支持此任务"
      : !account.models.includes(modelId) ? "账号目录中没有此模型" : null;
    return { name: sourceId === "chatgpt-web" ? "ChatGPT" : account?.displayName ?? sourceId, modelId, problem };
  }
  const provider = snapshot.providers.find((item) => item.id === sourceId);
  const problem = !provider ? "连接已移除"
    : !provider.enabled ? "连接已停用"
    : !provider.models.includes(modelId) || !canAssign(provider, task, modelId) ? "模型已失效，请重选"
    : !snapshot.vaultAvailable && provider.hasSecret ? "安全凭据库不可用"
    : !provider.hasSecret && provider.protocol === "gemini-official" ? "缺少密钥"
    : provider.lastTestOk === false ? "上次连接检测失败" : null;
  return { name: provider?.name ?? "原服务", modelId, problem };
}
