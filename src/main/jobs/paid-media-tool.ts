import { gptCatalogEvidence } from "./gpt-catalog-gate";
import { isEpisodeFrozen } from "../../shared/rework-impact";
import { randomUUID } from "node:crypto";
import { defaultProviderRateLimiter } from "./provider-rate-limiter";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import path from "node:path";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { checkOutboundAccess, type OutboundBinding, type OutboundScope } from "./outbound-check";
import { RemoteRequestRejectedError } from "../providers/remote-rejection";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import {
  attachBudgetRemoteTaskId, authorizeAndReserveBudget, markBudgetEntryDispatched,
  releaseUnsentBudget, settleBudgetEntry,
} from "./budget-ledger";
import { acquireDirectPaidSlot } from "./direct-paid-slot";
import { quotePaidAction } from "./budget-pricing";

type Tool = "lipsync" | "sts" | "image";
type ToolInput = {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  shot: Shot;
  projectId: string;
  capability: Tool;
  sourceId: string;
  modelId: string;
  creds: NonNullable<ReturnType<GlobalConfigStore["getProviderCredentials"]>>;
  inputSha256: string;
  maskedEdit?: boolean;
  note: string;
  files: string[];
  outbound?: OutboundBinding;
  assetIds?: string[];
  extraDigests?: string[];
  assertCurrent: (ws: ProjectWorkspace, current: Shot) => void;
  // Return a synchronous SQLite mutation. No I/O awaits between writing the candidate and settling.
  fetcher?: typeof fetch;
  execute: (onReceipt: (id: string) => void, send: typeof fetch) => Promise<() => { takeId: string; mediaPath: string }>;
  message: string;
};

export async function runPaidMediaTool(input: ToolInput) {
  const { projects, globalConfig, projectId, shot, capability, sourceId, modelId, creds } = input;
  if (shot.locked) return { ok: false, message: "当前镜头已锁定，请先解锁再提交付费处理。" };
  const quote = quotePaidAction({ kind: capability, durationSec: shot.durationSec, modelId });
  let ledgerId: string | undefined;
  let release: (() => void) | undefined;
  let dispatched = false;
  let dispatchId: string | undefined;
  let remoteTaskId: string | undefined;
  try {
    const paths = projects.withProjectDb(projectId, (_db, dir) =>
      input.files.map(file => path.relative(dir, file).split(path.sep).join("/")));
    const hashes = input.files.map(file => sha256FileSyncChunked(file));
    const scope: OutboundScope = {
      kinds: capability === "image" ? ["text", "image"] : capability === "sts" ? ["audio"] : ["video", "audio"],
      paths, assetIds: input.assetIds?.slice(), digests: [...hashes, ...(input.extraDigests ?? [])],
    };
    const outbound = checkOutboundAccess(projects, globalConfig, projectId,
      { source: "provider", sourceId }, scope, input.outbound);
    const evidence = () => capability === "image" ? gptCatalogEvidence(globalConfig.getSnapshot(),
      { source: "provider", sourceId, modelId }, "image") : null;
    const observed = evidence();
    const assertCurrent = () => {
      checkOutboundAccess(projects, globalConfig, projectId, outbound, scope, outbound);
      const route = globalConfig.getSnapshot().routing[capability];
      const ws = projects.openProject(projectId);
      const current = ws.shots.find(item => item.id === shot.id);
      if (!current || isEpisodeFrozen(ws, current.episodeId) || JSON.stringify(current) !== JSON.stringify(shot) ||
          route?.source !== "provider" || route.sourceId !== sourceId || route.modelId !== modelId ||
          input.files.some((file, i) => sha256FileSyncChunked(file) !== hashes[i])) {
        throw new Error("镜头、素材或服务路由已变化，请重新确认。");
      }
      input.assertCurrent(ws, current);
      if (observed !== evidence()) throw Error("图片目录依据已变化，请重新确认。");
    };
    const entry = projects.withProjectDb(projectId, db => authorizeAndReserveBudget(db, {
      projectId, shotId: shot.id, kind: capability, quotedCents: quote.quotedCents,
      ...(capability === "image" && input.maskedEdit ? { dispatchId: "masked_edit_" + randomUUID() } : {}),
      inputSha256: input.inputSha256, providerLabel: creds.view.name, modelId, note: input.note,
    }));
    ledgerId = entry.id;
    dispatchId = entry.dispatchId;
    release = await acquireDirectPaidSlot({
      projectId, ledgerId: entry.id, globalConfig, sourceId, modelId,
      protocol: creds.view.protocol, baseUrl: creds.view.baseUrl, apiKey: creds.apiKey,
      secondaryKey: creds.secondaryKey, capability, files: input.files,
      assertCurrent,
    });
    const send: typeof fetch = async (url, init) => {
      if (init?.method?.toUpperCase() === "POST") {
        if (dispatched) throw new Error("禁止重复派发。");
        projects.withProjectDb(projectId, db => markBudgetEntryDispatched(db, entry, null, assertCurrent));
        dispatched = true;
      }
      const transport = defaultProviderRateLimiter.monitor(`${creds.view.protocol}:${sourceId}`, capability, input.fetcher ?? fetch);
      return transport(url, { ...init, redirect: "error" });
    };
    const commit = await input.execute(id => {
      if (!id.trim()) return;
      remoteTaskId = id.trim();
      projects.withProjectDb(projectId, db => attachBudgetRemoteTaskId(db, entry.id, remoteTaskId!));
    }, send);
    if (!dispatched) throw new Error("未派发请求。");
    return projects.withProjectDb(projectId, db => db.transaction(() => {
      const current = db.get<{status: string}>("SELECT status FROM budget_ledger WHERE id = ? AND project_id = ? AND dispatch_id = ? AND dispatched_to_network = 1", entry.id, projectId, entry.dispatchId);
      if (current?.status !== "reserved") throw new Error("任务已核账，请复核状态。");
      const result = commit();
      settleBudgetEntry(db, entry.id, "succeeded", { remoteTaskId });
      return { ok: true, ...result, workspace: projects.openProject(projectId), message: input.message };
    }));
  } catch (error) {
    const reason = !ledgerId && error instanceof Error ? error.message : dispatched ? "服务请求或回片处理失败。" : "预算、路由或素材已变化，未派发请求。";
    const unknown = dispatched && (!!remoteTaskId || !(error instanceof RemoteRequestRejectedError));
    const message = unknown ? reason + "；费用待核实，请先查单，不可重复提交。" : reason;
    if (ledgerId) {
      const id = ledgerId;
      projects.withProjectDb(projectId, db => db.transaction(() => {
        if (!dispatched) return releaseUnsentBudget(db, id, reason.slice(0, 200));
        const current = db.get<{status: string}>("SELECT status FROM budget_ledger WHERE id = ? AND project_id = ? AND dispatch_id = ? AND dispatched_to_network = 1", id, projectId, dispatchId ?? null);
        if (current?.status === "reserved") {
          settleBudgetEntry(db, id, unknown ? "unknown" : "failed", { remoteTaskId, note: message.slice(0, 200) });
        }
      }));
    }
    return { ok: false, message };
  } finally {
    release?.();
  }
}
