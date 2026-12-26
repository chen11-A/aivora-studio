import { isChatGptScriptModel, type ModelCenterSnapshot } from "./types/provider";

export function supportsRepairSheet(snapshot: ModelCenterSnapshot | null): boolean {
  const route = snapshot?.routing.script;
  if (!route || route.source !== "oauth" || route.sourceId !== "chatgpt-web" || !isChatGptScriptModel(route.modelId)) {
    return false;
  }
  const account = snapshot?.oauthAccounts.find(a => a.providerId === route.sourceId);
  return account?.status === "connected" && account.models.includes(route.modelId)
    && account.catalog?.imageInputs?.[route.modelId] === "declared";
}
