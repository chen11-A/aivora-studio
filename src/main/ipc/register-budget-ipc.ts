import { productionDispatches } from "../jobs/production-dispatches";
import type { IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type {
  BudgetSummaryView,
  ConfirmMediaCharge,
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
import { previewMediaCharge, confirmMediaCharge } from "../jobs/xai-charge-review";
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

  handle(IPC_CHANNELS.BUDGET_GET_OVERVIEW, (projectId: string, detail?: "production"): ProjectBudgetOverview => {
    // Reconcile orphan running jobs first so ledger & job state are consistent before display
    if (detail !== "production") deps.jobs.listJobs(projectId);
    return deps.projects.withProjectDb(projectId, (db) => ({
      ...(detail === "production" ? { production: productionDispatches(db, projectId) } : {}),
      summary: getProjectBudgetSummary(db, projectId),
      recoveryItems: classifyCrashRecoveryMatrix(db, projectId).map((item) => {
        if (item.action !== "skip_already_done" || !["video", "image"].includes(item.kind)) return item;
        const mediaReview = previewMediaCharge(db, projectId, item.ledgerId);
        return mediaReview ? { ...item, mediaReview, reason: "生成已完成，未收到金额回执。请用原账号核对账单。" } : item;
      }),
    }));
  });

  handle(
    IPC_CHANNELS.BUDGET_SET_CAP,
    (input: SetProjectBudgetCapInput): BudgetSummaryView => {
      if (!Number.isSafeInteger(input.maxBudgetCents) || input.maxBudgetCents < 0 ||
          (input.hardFreeze !== undefined && typeof input.hardFreeze !== "boolean") ||
          (input.freezeOnly !== undefined && (typeof input.freezeOnly !== "boolean" || typeof input.hardFreeze !== "boolean"))) {
        throw new Error("预算无效，未修改当前上限或暂停状态。");
      }
      return deps.projects.withProjectDb(input.projectId, db => db.transaction(() => {
        const current = getProjectBudgetSummary(db, input.projectId);
        if (input.fundingChange !== undefined) {
          const change = input.fundingChange;
          if (!change || typeof change.creditsOnly !== "boolean" || change.expectedAt !== current.fundingChangedAt ||
              input.hardFreeze !== undefined || input.freezeOnly !== undefined ||
              input.maxBudgetCents !== current.maxBudgetCents || change.creditsOnly === current.creditsOnly)
            throw new Error("资金设置已变化或无效，请刷新后重新确认。");
          const previous = current.fundingChangedAt ? Date.parse(current.fundingChangedAt) : 0;
          const now = new Date(Math.max(Date.now(), previous + 1)).toISOString();
          db.run(`INSERT INTO budget_policies(project_id,max_budget_cents,currency,hard_freeze,updated_at,credits_only,funding_changed_at)
            VALUES (?,0,'USD',0,?,?,?) ON CONFLICT(project_id) DO UPDATE SET
            credits_only=excluded.credits_only, funding_changed_at=excluded.funding_changed_at, updated_at=excluded.updated_at`,
            input.projectId, now, change.creditsOnly ? 1 : 0, now);
          return getProjectBudgetSummary(db, input.projectId);
        }
        if (input.freezeOnly && !input.hardFreeze && current.maxBudgetCents !== input.maxBudgetCents) {
          throw new Error("预算已变化，请刷新核对后再恢复付费。");
        }
        return setProjectBudgetCap(db, input.projectId, input.freezeOnly ? current.maxBudgetCents : input.maxBudgetCents, {
          hardFreeze: input.hardFreeze ?? current.hardFreeze,
        });
      }));
    },
  );

  handle(IPC_CHANNELS.BUDGET_CONFIRM_MEDIA_CHARGE, (input: ConfirmMediaCharge) =>
    deps.projects.withProjectDb(input.projectId, (db) => confirmMediaCharge(db, input)));

  handle(
    IPC_CHANNELS.BUDGET_RESUME_PLANNED,
    async (input: ResumePlannedLedgerInput): Promise<ResumePlannedLedgerResult> => {
      deps.jobs.listJobs(input.projectId);
      const item = deps.projects.withProjectDb(input.projectId, (db) =>
        db.transaction(() => {
          const entry = classifyCrashRecoveryMatrix(db, input.projectId)
            .find((candidate) => candidate.ledgerId === input.ledgerId);
          if (entry?.action === "skip_already_done") {
            if (db.get("SELECT 1 FROM budget_ledger WHERE id=? AND project_id=? AND status='unknown_hold'",
              entry.ledgerId, input.projectId)) {
              return { ...entry, action: "blocked_pending_verification" as const,
                reason: "费用仍待核对，未重发或改账。" };
            }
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
