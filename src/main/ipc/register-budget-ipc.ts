import type { IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type {
  BudgetSummaryView,
  ProjectBudgetOverview,
  ResumePlannedLedgerInput,
  ResumePlannedLedgerResult,
  SetProjectBudgetCapInput,
} from "../../shared/types/budget";
import {
  classifyCrashRecoveryMatrix,
  getProjectBudgetSummary,
  setProjectBudgetCap,
  settleBudgetEntry,
  releaseUnsentBudget,
} from "../jobs/budget-ledger";
import type { GenerationJobQueue } from "../jobs/job-queue";
import type { ProjectStore } from "../storage/project-store";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";

export type BudgetIpcDeps = {
  projects: ProjectStore;
  jobs: GenerationJobQueue;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
};

export function registerBudgetIpcHandlers(deps: BudgetIpcDeps): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);

  handle(IPC_CHANNELS.BUDGET_GET_OVERVIEW, (projectId: string): ProjectBudgetOverview => {
    // Reconcile orphan running jobs first so ledger & job state are consistent before display
    deps.jobs.listJobs(projectId);
    return deps.projects.withProjectDb(projectId, (db) => ({
      summary: getProjectBudgetSummary(db, projectId),
      recoveryItems: classifyCrashRecoveryMatrix(db, projectId),
    }));
  });

  handle(
    IPC_CHANNELS.BUDGET_SET_CAP,
    (input: SetProjectBudgetCapInput): BudgetSummaryView => {
      const safeCents =
        typeof input.maxBudgetCents === "number" && Number.isFinite(input.maxBudgetCents)
          ? Math.max(0, Math.round(input.maxBudgetCents))
          : 0;
      return deps.projects.withProjectDb(input.projectId, (db) => {
        const current = getProjectBudgetSummary(db, input.projectId);
        return setProjectBudgetCap(db, input.projectId, safeCents, {
          hardFreeze: input.hardFreeze ?? current.hardFreeze,
        });
      });
    },
  );

  handle(
    IPC_CHANNELS.BUDGET_RESUME_PLANNED,
    async (input: ResumePlannedLedgerInput): Promise<ResumePlannedLedgerResult> => {
      deps.jobs.listJobs(input.projectId);
      const item = deps.projects.withProjectDb(input.projectId, (db) =>
        db.transaction(() => {
          const entry = classifyCrashRecoveryMatrix(db, input.projectId)
            .find((candidate) => candidate.ledgerId === input.ledgerId);
          if (entry?.action === "skip_already_done") {
            settleBudgetEntry(db, entry.ledgerId, "succeeded", {
              note: "本次任务已完成，按预估暂记，实付金额以服务商账单为准。",
            });
          }
          return entry;
        }),
      );
      if (!item) {
        return {
          ok: false,
          action: "skipped",
          message: "该中断台账记录已处理或不存在。",
        };
      }
      if (item.action === "skip_already_done") {
        return { ok: true, action: "skipped", message: item.reason };
      }
      if (item.action === "get_only_query" || item.action === "blocked_pending_verification") {
        return {
          ok: false,
          action: "blocked_unknown",
          message: item.reason,
        };
      }
      deps.projects.withProjectDb(input.projectId, db =>
        releaseUnsentBudget(db, item.ledgerId, "旧批准已失效，释放未派发预占"));
      return {
        ok: true, action: "skipped",
        message: "未重新发送。请从原镜头重新预览、核对费用并确认。",
      };
    },
  );
}
