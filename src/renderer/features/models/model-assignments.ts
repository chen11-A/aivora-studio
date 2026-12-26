import { bindingProblem } from "@shared/task-availability";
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
  return Boolean(provider.catalogModels?.includes(model)) && allowsProviderUse(provider, task, model) &&
    supportsProviderModel(task, provider.protocol, model);
}

export function routeId(route: RouteBinding | null | undefined) {
  return route ? JSON.stringify([route.source, route.sourceId, route.modelId]) : "";
}

export function routeOptionsFor(snapshot: ModelCenterSnapshot, task: CapabilityKey) {
  const options: { value: string; label: string; binding: RouteBinding }[] = [];
  function add(binding: RouteBinding, label: string) {
    if (bindingProblem(snapshot, task, binding)) return;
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
    const problem = bindingProblem(snapshot, task, route);
    return { name: sourceId === "chatgpt-web" ? "ChatGPT" : account?.displayName ?? sourceId, modelId, problem };
  }
  const provider = snapshot.providers.find((item) => item.id === sourceId);
  const problem = bindingProblem(snapshot, task, route);
  return { name: provider?.name ?? "原服务", modelId, problem };
}
