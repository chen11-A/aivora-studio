import type { OAuthAccountView } from "../../shared/types/provider";
import { supportsOAuthModel } from "../../shared/oauth-model-routing";
import { GROK_API } from "./grok-oauth";

export async function fetchGrokCatalog(token: string, fetcher: typeof fetch) {
  const response = await fetcher(GROK_API + "/models", {
    headers: { Authorization: "Bearer " + token },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("Grok 模型目录请求失败");
  const json = await response.json() as { data?: Array<{ id?: unknown; deprecated?: boolean }> };
  const ids = new Set<string>();
  for (const item of Array.isArray(json?.data) ? json.data : []) {
    const id = item?.id;
    if (typeof id !== "string" || item.deprecated || !/^grok-[a-z0-9._:-]{1,115}$/i.test(id)) continue;
    if ((["script", "image", "video"] as const).some(cap => supportsOAuthModel(cap, "grok-web", id))) ids.add(id);
  }
  if (!ids.size) throw new Error("未返回可用模型");
  const models = [...ids].sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  const names = Object.fromEntries(models.map(id => [id, id]));
  return { models, catalog: { names, fetchedAt: new Date().toISOString(), listedCount: ids.size } };
}

/** Old account records have no provenance. Preserve those entries as manual until explicitly edited. */
export function customGrokModels(account: OAuthAccountView | undefined) {
  return account?.models.filter(id => !Object.hasOwn(account.catalog?.names ?? {}, id)) ?? [];
}
