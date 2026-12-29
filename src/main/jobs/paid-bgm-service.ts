import { trackPaidGeneration } from "./in-flight-generation";
import { defaultProviderRateLimiter, resolveProviderGlobalConcurrencyLimit } from "./provider-rate-limiter";
import { createHash } from "node:crypto";
import { isMusicProviderModel } from "../../shared/types/provider";
import { consumeAuxiliaryApproval } from "./auxiliary-approval";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { AmbiguousRemoteError } from "../providers/kling-adapter";
import { runGeminiMusicGeneration } from "../providers/gemini-official-adapter";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import {
  authorizeAndReserveBudget,
  type BudgetLedgerEntry,
  markBudgetEntryDispatched,
  quotePaidAction,
  releaseUnsentBudget,
  settleBudgetEntry,
} from "./budget-ledger";

export type GenerateProjectBgmResult = {
  ok: boolean;
  projectId: string;
  status?: "succeeded" | "failed" | "unknown";
  ledgerId?: string;
  candidateAssetId?: string;
  candidateMediaPath?: string;
  modelId?: string;
  workspace?: ProjectWorkspace;
  message: string;
};

export type BgmRunner = typeof runGeminiMusicGeneration;

/**
 * F16: Unified paid Lyria BGM entrypoint routed strictly through SQLite `budget_ledger`:
 * - Atomic `BEGIN IMMEDIATE` budget-cap & cross-window duplicate guard before any network call.
 * - If remote music generation succeeds but local DB/disk registration fails, transitions ledger to
 *   `unknown_hold` (NEVER releases reservation to 0 or allows blind re-charge!).
 */
export async function generateProjectBgmWithBudget(
  deps: {
    projects: ProjectStore;
    globalConfig: GlobalConfigStore;
    musicRunner?: BgmRunner;
    fetcher?: typeof fetch;
  },
  input: { projectId: string; prompt: string; providerId?: string; modelId?: string; approvalId?: string },
): Promise<GenerateProjectBgmResult> {
  const musicModel = input.modelId;
  const gemini = deps.globalConfig.getSnapshot().providers.find((p) => p.id === input.providerId);
  if (!gemini || !musicModel || !isMusicProviderModel(gemini, musicModel)) {
    return {
      ok: false,
      projectId: input.projectId,
      status: "failed",
      message: "请选择可用的 Lyria 配乐模型。仅视频连接不会用于配乐，可使用本地配乐。",
    };
  }
  let assertApproval: ReturnType<typeof consumeAuxiliaryApproval>;
  try {
    assertApproval = consumeAuxiliaryApproval(deps.projects, deps.globalConfig, {
      kind: "music", projectId: input.projectId, providerId: gemini.id, modelId: musicModel, prompt: input.prompt,
    }, input.approvalId);
  } catch (error) {
    return { ok: false, projectId: input.projectId, status: "failed", message: error instanceof Error ? error.message : String(error) };
  }
  const creds = deps.globalConfig.getProviderCredentials(gemini.id);
  if (!creds?.apiKey) {
    return {
      ok: false,
      projectId: input.projectId,
      status: "failed",
      message: "Gemini API Key 不可用，请在模型中心重新保存。",
    };
  }
  const projectDir = deps.projects.resolveProjectDir(input.projectId);
  if (!projectDir) {
    return { ok: false, projectId: input.projectId, status: "failed", message: "作品目录不存在" };
  }

  const normalizedPrompt = input.prompt.trim();
  const inputSha256 = createHash("sha256")
    .update(JSON.stringify({ kind: "music", projectId: input.projectId, modelId: musicModel, prompt: normalizedPrompt }))
    .digest("hex");

  const quote = quotePaidAction({ kind: "music", modelId: musicModel });
  let entry: BudgetLedgerEntry;
  try {
    entry = deps.projects.withProjectDb(input.projectId, (db) =>
      authorizeAndReserveBudget(db, {
        projectId: input.projectId,
        kind: "music",
        quotedCents: quote.quotedCents,
        approvalId: input.approvalId,
        inputSha256,
        providerLabel: gemini.name,
        modelId: musicModel,
        note: "Lyria 候选配乐",
      }),
    );
  } catch (err) {
    return {
      ok: false,
      projectId: input.projectId,
      status: "failed",
      message: err instanceof Error ? err.message : String(err),
    };
  }

  const ledgerId = entry.id;
  let remoteSucceeded = false;
  let dispatched = false;
  let releaseSlot: (() => void) | null = null;
  const finish = trackPaidGeneration(input.projectId, ledgerId);
  const runner = deps.musicRunner ?? runGeminiMusicGeneration;
  try {
    releaseSlot = await defaultProviderRateLimiter.acquire(`${creds.view.protocol}:${gemini.id}`, 4, undefined, {
      capability: "music",
      globalLimit: resolveProviderGlobalConcurrencyLimit(creds.view.protocol, creds.view.baseUrl),
    });
    // The queue can outlive the confirmation or the connection it approved.
    const current = deps.globalConfig.getProviderCredentials(gemini.id);
    if (!current || !isMusicProviderModel(current.view, musicModel) ||
        current.view.baseUrl !== creds.view.baseUrl || current.apiKey !== creds.apiKey) {
      throw new Error("配乐模型或授权已变化，请重新确认。");
    }
    deps.projects.withProjectDb(input.projectId, (db) =>
      markBudgetEntryDispatched(db, entry, null, assertApproval),
    );
    dispatched = true;
    const media = await runner(
      {
        baseUrl: creds.view.baseUrl,
        apiKey: creds.apiKey,
        modelId: musicModel,
        prompt: normalizedPrompt,
        projectDir,
      },
      defaultProviderRateLimiter.monitor(`${creds.view.protocol}:${gemini.id}`, "music", deps.fetcher ?? fetch),
    );
    remoteSucceeded = true;

    const stamp = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    const { assetId, workspace } = deps.projects.registerProjectBgmCandidate({
      projectId: input.projectId,
      name: `AI 候选配乐 · ${musicModel} (${stamp})`,
      mediaPath: media.mediaPath,
      mediaSha256: media.mediaSha256,
      description: normalizedPrompt.slice(0, 120) || "Lyria AI 候选配乐（待试听）",
    });

    deps.projects.withProjectDb(input.projectId, (db) =>
      settleBudgetEntry(db, ledgerId, "succeeded"),
    );

    return {
      ok: true,
      projectId: input.projectId,
      status: "succeeded",
      ledgerId,
      candidateAssetId: assetId,
      candidateMediaPath: media.mediaPath,
      modelId: musicModel,
      workspace,
      message: `已通过 ${musicModel} 生成并登记候选配乐（未覆盖当前配乐，重启或清理缓存也不会丢失）`,
    };
  } catch (err) {
    const isUnknown = remoteSucceeded || dispatched || err instanceof AmbiguousRemoteError;
    // Remote error text can contain credentials, prompt data or a signed download URL.
    const msg = remoteSucceeded
      ? "远端配乐已生成，本地入库失败。费用待核实（UNKNOWN），请先核对账单，避免重复提交。"
      : isUnknown
        ? "配乐已提交，费用待核实（UNKNOWN）。请先核对供应商账单，避免重复提交。"
        : `AI 配乐未发送：${err instanceof Error ? err.message : "请重新确认。"}`;
    deps.projects.withProjectDb(input.projectId, (db) =>
      dispatched
        ? settleBudgetEntry(db, ledgerId, "unknown", { note: msg })
        : releaseUnsentBudget(db, ledgerId, "配乐请求在派发前被拦截"),
    );
    return {
      ok: false,
      projectId: input.projectId,
      status: isUnknown ? "unknown" : "failed",
      ledgerId,
      message: msg,
    };
  } finally {
    releaseSlot?.();
    finish();
  }
}
