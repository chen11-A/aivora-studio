import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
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
  note: string;
  files: string[];
  assertCurrent: (ws: ProjectWorkspace, current: Shot) => void;
  // Return a synchronous SQLite mutation. No I/O awaits between writing the candidate and settling.
  execute: (onReceipt: (id: string) => void) => Promise<() => { takeId: string; mediaPath: string }>;
  message: string;
};

export async function runPaidMediaTool(input: ToolInput) {
  const { projects, globalConfig, projectId, shot, capability, sourceId, modelId, creds } = input;
  const quote = quotePaidAction({ kind: capability, durationSec: shot.durationSec, modelId });
  let ledgerId: string | undefined;
  let release: (() => void) | undefined;
  let dispatched = false;
  let remoteTaskId: string | undefined;
  try {
    const entry = projects.withProjectDb(projectId, db => authorizeAndReserveBudget(db, {
      projectId, shotId: shot.id, kind: capability, quotedCents: quote.quotedCents,
      inputSha256: input.inputSha256, providerLabel: creds.view.name, modelId, note: input.note,
    }));
    ledgerId = entry.id;
    release = await acquireDirectPaidSlot({
      projectId, ledgerId: entry.id, globalConfig, sourceId, modelId,
      protocol: creds.view.protocol, baseUrl: creds.view.baseUrl, apiKey: creds.apiKey,
      secondaryKey: creds.secondaryKey, capability, files: input.files,
      assertCurrent: () => {
        const route = globalConfig.getSnapshot().routing[capability];
        const ws = projects.openProject(projectId);
        const current = ws.shots.find(item => item.id === shot.id);
        if (!current || JSON.stringify(current) !== JSON.stringify(shot) ||
            route?.source !== "provider" || route.sourceId !== sourceId || route.modelId !== modelId) {
          throw new Error("镜头或服务路由已变化，请重新确认。");
        }
        input.assertCurrent(ws, current);
      },
    });
    projects.withProjectDb(projectId, db => markBudgetEntryDispatched(db, entry));
    dispatched = true;
    const commit = await input.execute(id => {
      if (!id.trim()) return;
      remoteTaskId = id.trim();
      projects.withProjectDb(projectId, db => attachBudgetRemoteTaskId(db, entry.id, remoteTaskId!));
    });
    return projects.withProjectDb(projectId, db => db.transaction(() => {
      const current = db.get<{status: string}>("SELECT status FROM budget_ledger WHERE id = ?", entry.id);
      if (current?.status !== "reserved") throw new Error("任务已核账，请复核状态。");
      const result = commit();
      settleBudgetEntry(db, entry.id, "succeeded", { remoteTaskId });
      return { ok: true, ...result, workspace: projects.openProject(projectId), message: input.message };
    }));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const unknown = dispatched && (!!remoteTaskId || !(error instanceof RemoteRequestRejectedError));
    const message = unknown ? reason + "；费用待核实，请先查单，不可重复提交。" : reason;
    if (ledgerId) {
      const id = ledgerId;
      projects.withProjectDb(projectId, db => db.transaction(() => {
        if (!dispatched) return releaseUnsentBudget(db, id, reason.slice(0, 200));
        const current = db.get<{status: string}>("SELECT status FROM budget_ledger WHERE id = ?", id);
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
