import { canonicalJson } from "../core/json";
import { z } from "zod";
import type { ProviderName } from "./contracts";
import { bounded, transportOnce, type NetworkDependencies } from "./http";

export interface ProviderAccountScope {
  readonly provider: ProviderName;
  readonly accountId: string;
  readonly credentialRevision: string;
  readonly billingScope: string;
  readonly remoteProjectId: string;
  readonly organizationId?:string;
}
export interface ProviderModelListing {
  readonly id: string;
  readonly version: string | null;
  readonly methods: readonly string[];
  readonly status: "listed-only";
  readonly shutdownDate?: string | null;
}
export interface ModelDiscoveryResult {
  readonly account: ProviderAccountScope;
  readonly models: readonly ProviderModelListing[];
  readonly checkedAt: number;
}
export interface DiscoveryDependencies extends NetworkDependencies {
  readonly resolveCredential: (account: ProviderAccountScope) => string | null;
  readonly currentAccount: () => ProviderAccountScope | null;
  readonly now?: () => number;
}
const googlePage = z.object({
  models: z.array(z.object({ name: z.string().regex(/^models\/[a-zA-Z0-9_.-]+$/), version: z.string().optional(),
    supportedGenerationMethods: z.array(z.string()).optional() })).default([]),
  nextPageToken: z.string().optional(),
});
const openAiPage = z.object({
  object: z.literal("list"),
  data: z.array(z.object({ id: z.string().min(1), object: z.literal("model"), shutdown_date: z.string().nullable().optional() })),
  has_more: z.boolean().optional(), last_id: z.string().nullable().optional(),
});
export function sameAccount(a: ProviderAccountScope, b: ProviderAccountScope): boolean { return canonicalJson(a) === canonicalJson(b); }
function assertCurrent(account: ProviderAccountScope, deps: DiscoveryDependencies): void {
  const current = deps.currentAccount();
  if (!current || !sameAccount(account, current)) throw new Error("当前供应商账户已变化，发现结果失效。");
}
/** Explicitly user-invoked read-only discovery. A listed model is never a
 * verified task capability, credit proof, or permission to generate. */
export async function discoverModels(account: ProviderAccountScope, deps: DiscoveryDependencies): Promise<ModelDiscoveryResult> {
  account = Object.freeze({ ...account });
  if (!["google", "openai"].includes(account.provider) ||
      ![account.accountId, account.credentialRevision, account.billingScope, account.remoteProjectId].every(v => typeof v === "string" && v.trim())) throw new Error("账户配置无效。");
  assertCurrent(account, deps);
  const credential = deps.resolveCredential(account);
  if (!credential?.trim()) throw new Error("当前账户没有可用密钥。");
  return await bounded(deps, async signal => {
    const models = new Map<string, ProviderModelListing>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 100; page++) {
      assertCurrent(account, deps);
      const google = account.provider === "google";
      const url = new URL(google ? "https://generativelanguage.googleapis.com/v1beta/models" : "https://api.openai.com/v1/models");
      if (cursor) url.searchParams.set(google ? "pageToken" : "after", cursor);
      const headers: Record<string, string> = google ? { "x-goog-api-key": credential } :
        { Authorization: `Bearer ${credential}`, "OpenAI-Project": account.remoteProjectId,
          ...(account.organizationId?{"OpenAI-Organization":account.organizationId}:{}) };
      const response = await transportOnce(deps, signal, url.toString(), headers, "GET");
      if(!google&&account.organizationId&&response.headers.get("openai-organization")!==account.organizationId)
        throw Error("OpenAI 模型目录未证明批准的组织归属。");
      let raw: unknown;
      try { raw = await response.json(); } catch { throw new Error("模型目录响应不是有效 JSON。"); }
      if (signal.aborted) throw new Error("请求已取消。");
      assertCurrent(account, deps);
      if (google) {
        const parsed = googlePage.safeParse(raw);
        if (!parsed.success) throw new Error("Google 模型目录结构无效。");
        for (const row of parsed.data.models) {
          const id = row.name.slice("models/".length);
          models.set(id, { id, version: row.version ?? null, methods: row.supportedGenerationMethods ?? [], status: "listed-only" });
        }
        cursor = parsed.data.nextPageToken;
      } else {
        const parsed = openAiPage.safeParse(raw);
        if (!parsed.success) throw new Error("OpenAI 模型目录结构无效。");
        for (const row of parsed.data.data) models.set(row.id, { id: row.id, version: null, methods: [], status: "listed-only", shutdownDate: row.shutdown_date ?? null });
        cursor = parsed.data.has_more ? parsed.data.last_id ?? undefined : undefined;
        if (parsed.data.has_more && !cursor) throw new Error("模型目录分页缺少下页标识。");
      }
      if (!cursor) return { account, models: [...models.values()], checkedAt: (deps.now ?? Date.now)() };
      if (cursors.has(cursor)) throw new Error("模型目录分页重复，已停止。");
      cursors.add(cursor);
    }
    throw new Error("模型目录页数超过本地读取上限。");
  });
}
