import { isOpenAiProject } from "../../shared/openai-catalog";
import { bindingProblem } from "../../shared/task-availability";
import type { ModelCenterSnapshot, RouteBinding } from "../../shared/types/provider";

// Directory observations are not a balance, grant, or proof of endpoint entitlement.
// Do not infer a remote expiry date. Local approval deadlines are checked separately.
export function gptCatalogEvidence(state: ModelCenterSnapshot, binding: RouteBinding,
  capability: "script" | "image", needsImage = false): string | null {
  const member = binding.source === "oauth" && binding.sourceId === "chatgpt-web";
  if (binding.source === "oauth" && !member) throw Error("此会员连接尚未开放本任务，请重新选择。");
  const provider = binding.source === "provider" ? state.providers.find(p => p.id === binding.sourceId) : undefined;
  if (binding.source === "provider" && !provider) throw Error("当前连接已移除，请重新选择。");
  if (!member && (!provider || !isOpenAiProject(provider.protocol, provider.baseUrl))) return null;
  const issue = bindingProblem(state, capability, binding);
  if (issue) throw Error(issue);
  const account = member ? state.oauthAccounts.find(a => a.providerId === binding.sourceId) : undefined;
  const observed = member ? account?.catalog?.fetchedAt : provider?.catalogCheckedAt;
  if (!observed || !Number.isFinite(Date.parse(observed)) || Date.parse(observed) > Date.now() || provider?.catalogError)
    throw Error("缺少有效的 GPT 目录读取时间或最近读取失败，请刷新当前连接后重新确认。");
  if (member && (capability !== "script" ||
      (needsImage && account?.catalog?.imageInputs?.[binding.modelId] !== "declared")))
    throw Error("当前会员目录不能证明该项图片权限。");
  return JSON.stringify([binding.source, binding.sourceId, binding.modelId, observed, provider?.protocol, capability]);
}
