import { getProjectBudgetSummary } from "./budget-policy";
export { getProjectBudgetSummary, setProjectBudgetCap, type BudgetSummary } from "./budget-policy";
import { isActiveReservation } from "./in-flight-generation";
import { randomUUID } from "node:crypto";
import type { SqliteDriver } from "../storage/sqlite-driver";
import type { BudgetQuote, PaidActionKind } from "./budget-pricing";

export { quotePaidAction, type BudgetQuote, type PaidActionKind } from "./budget-pricing";

export type BudgetLedgerStatus =
  | "quoted"
  | "reserved"
  | "settled"
  | "settled_estimated"
  | "unknown_hold"
  | "released";

export type BudgetLedgerEntry = {
  id: string;
  projectId: string;
  jobId: string | null;
  shotId: string | null;
  kind: PaidActionKind;
  status: BudgetLedgerStatus;
  quotedCents: number;
  reservedCents: number;
  settledCents: number | null;
  approvalId: string;
  dispatchId: string;
  inputSha256: string;
  remoteTaskId: string | null;
  dispatchedToNetwork: boolean;
  providerLabel: string;
  modelId: string;
  note: string;
  createdAt: string;
  updatedAt: string;
};

export type CrashRecoveryAction =
  | "skip_already_done"
  | "get_only_query"
  | "blocked_pending_verification"
  | "resumable_if_zero_drift";

export type CrashRecoveryItem = {
  ledgerId: string;
  jobId: string | null;
  shotId: string | null;
  kind: PaidActionKind;
  action: CrashRecoveryAction;
  remoteTaskId: string | null;
  inputSha256: string;
  reason: string;
};

function rowToLedgerEntry(row: Record<string, unknown>): BudgetLedgerEntry {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    jobId: row.job_id ? String(row.job_id) : null,
    shotId: row.shot_id ? String(row.shot_id) : null,
    kind: String(row.kind) as PaidActionKind,
    status: String(row.status) as BudgetLedgerStatus,
    quotedCents: Number(row.quoted_cents ?? 0),
    reservedCents: Number(row.reserved_cents ?? 0),
    settledCents: row.settled_cents === null || row.settled_cents === undefined ? null : Number(row.settled_cents),
    approvalId: String(row.approval_id),
    dispatchId: String(row.dispatch_id),
    inputSha256: String(row.input_sha256),
    remoteTaskId: row.remote_task_id ? String(row.remote_task_id) : null,
    dispatchedToNetwork: Number(row.dispatched_to_network ?? 0) === 1,
    providerLabel: String(row.provider_label ?? ""),
    modelId: String(row.model_id ?? ""),
    note: String(row.note ?? ""),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export type { BudgetQuote as PaidActionQuote };

/**
 * F16: Atomic main-process authorization & reservation inside a single `BEGIN IMMEDIATE` transaction.
 * - Eliminates dual-window race conditions and full-DB `LIMIT 50` pending blindspots.
 * - Persists `approvalId` and `dispatchId` BEFORE any network call is issued.
 */
export function authorizeAndReserveBudget(
  db: SqliteDriver,
  input: {
    projectId: string;
    jobId?: string | null;
    shotId?: string | null;
    kind: PaidActionKind;
    quotedCents: number;
    approvalId?: string;
    dispatchId?: string;
    inputSha256: string;
    providerLabel: string;
    modelId: string;
    note?: string;
  },
): BudgetLedgerEntry {
  const now = new Date().toISOString();
  const ledgerId = `led_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const approvalId = input.approvalId?.trim() || `appr_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const dispatchId = input.dispatchId?.trim() || `disp_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const quoted = Math.max(0, Math.round(input.quotedCents));

  return db.transaction(() => {
    // Full-DB pending duplicate guard (no LIMIT 50 blindspot; catches dual-window concurrent submit)
    const dupLedger = db.get<{ id: string; status: string }>(
      `SELECT id, status FROM budget_ledger
       WHERE project_id = ? AND input_sha256 = ? AND status IN ('reserved', 'unknown_hold')
       LIMIT 1`,
      input.projectId,
      input.inputSha256,
    );
    if (dupLedger) {
      throw new Error(
        dupLedger.status === "unknown_hold"
          ? "相同参数存在待核实（UNKNOWN）的在途扣费记录，已拦截重复提交；请先在任务抽屉凭任务号查单。"
          : "相同参数的付费任务已在执行中（跨窗口原子锁已拦截），请勿重复提交。",
      );
    }

    const dupJob = db.get<{ id: string; status: string }>(
      `SELECT id, status FROM jobs
       WHERE project_id = ? AND input_sha256 = ? AND status IN ('running', 'unknown')
       LIMIT 1`,
      input.projectId,
      input.inputSha256,
    );
    if (dupJob) {
      throw new Error(
        dupJob.status === "unknown"
          ? "数据库中存在相同参数的 UNKNOWN 任务，已拦截重复扣费，请先查单核实。"
          : "数据库中存在相同参数的运行中任务，已拦截重复扣费。",
      );
    }

    const summary = getProjectBudgetSummary(db, input.projectId);
    if (summary.creditsOnly) throw new Error("仅用赠金，无法证明不会扣实付，已拒绝预占。");
    if (summary.hardFreeze) {
      throw new Error(
        "预算已硬锁冻结（hard_freeze）：已禁止一切新付费派发，请先在预算设置中解除冻结后再试。",
      );
    }
    if (summary.maxBudgetCents > 0) {
      const committed =
        summary.settledCents + summary.estimatedSettledCents + summary.reservedCents + summary.unknownHoldCents;
      if (committed + quoted > summary.maxBudgetCents) {
        throw new Error(
          `预算上限拦截：当前已核实结算 $${(summary.settledCents / 100).toFixed(2)} + 按预估暂结 $${(summary.estimatedSettledCents / 100).toFixed(2)} + 预占/待核实 $${((summary.reservedCents + summary.unknownHoldCents) / 100).toFixed(2)} + 本次预估 $${(quoted / 100).toFixed(2)} 超出作品预算上限 $${(summary.maxBudgetCents / 100).toFixed(2)}，已拒绝发起请求。`,
        );
      }
    }

    db.run(
      `INSERT INTO budget_ledger
        (id, project_id, job_id, shot_id, kind, status, quoted_cents, reserved_cents, settled_cents,
         approval_id, dispatch_id, input_sha256, remote_task_id, dispatched_to_network, provider_label, model_id, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, NULL, ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?)`,
      ledgerId,
      input.projectId,
      input.jobId ?? null,
      input.shotId ?? null,
      input.kind,
      quoted,
      quoted,
      approvalId,
      dispatchId,
      input.inputSha256,
      input.providerLabel,
      input.modelId,
      input.note ?? "",
      now,
      now,
    );

    const inserted = db.get<Record<string, unknown>>(`SELECT * FROM budget_ledger WHERE id = ?`, ledgerId);
    return rowToLedgerEntry(inserted!);
  });
}

/** Final gate after the provider queue. Its own reservation already counts toward the cap. */
export function markBudgetEntryDispatched(
  db: SqliteDriver,
  reservation: string | BudgetLedgerEntry,
  remoteTaskId?: string | null,
  beforeDispatch?: () => void,
): void {
  const id = typeof reservation === "string" ? reservation : reservation.id;
  db.transaction(() => {
    const row = db.get<Record<string, unknown>>("SELECT * FROM budget_ledger WHERE id = ?", id);
    if (!row || row.status !== "reserved" || row.dispatched_to_network !== 0 ||
        row.reserved_cents !== row.quoted_cents) {
      throw new Error("预算预占已失效或请求已派发，未重复发送。");
    }
    if (typeof reservation !== "string" &&
        (row.project_id !== reservation.projectId || row.approval_id !== reservation.approvalId ||
         row.dispatch_id !== reservation.dispatchId || row.input_sha256 !== reservation.inputSha256 ||
         row.quoted_cents !== reservation.quotedCents || row.model_id !== reservation.modelId)) {
      throw new Error("排队期间审批或费用已变更，未发送请求。");
    }
    const budget = getProjectBudgetSummary(db, String(row.project_id));
    const committed = budget.settledCents + budget.estimatedSettledCents + budget.reservedCents + budget.unknownHoldCents;
    if (budget.creditsOnly) throw new Error("已改为仅用赠金，无法隔离实付，未发送。");
    if (budget.hardFreeze || (budget.maxBudgetCents > 0 && committed > budget.maxBudgetCents)) {
      throw new Error("排队期间预算被冻结或超出上限，未发送请求。");
    }
    // Commit any local attempt marker together with this dispatch, never before budget approval.
    beforeDispatch?.();
    const result = db.run(
      `UPDATE budget_ledger
       SET dispatched_to_network = 1, remote_task_id = COALESCE(?, remote_task_id), updated_at = ?
       WHERE id = ? AND status = 'reserved' AND dispatched_to_network = 0`,
      remoteTaskId ?? null, new Date().toISOString(), id,
    );
    if (Number(result.changes) !== 1) throw new Error("预算预占已失效，未发送请求。");
  });
}

/** A late provider reference belongs to an existing dispatch, even if new requests are now frozen. */
export function attachBudgetRemoteTaskId(db: SqliteDriver, ledgerId: string, remoteTaskId: string): void {
  db.run(
    "UPDATE budget_ledger SET remote_task_id = ?, updated_at = ? WHERE id = ? AND dispatched_to_network = 1",
    remoteTaskId, new Date().toISOString(), ledgerId,
  );
}

/** A rejected waiter must never release another dispatch's unknown hold or overwrite a settlement. */
export function releaseUnsentBudget(db: SqliteDriver, ledgerId: string, note: string): void {
  db.run(
    `UPDATE budget_ledger SET status = 'released', reserved_cents = 0, settled_cents = 0, note = ?, updated_at = ?
     WHERE id = ? AND status = 'reserved' AND dispatched_to_network = 0`,
    note, new Date().toISOString(), ledgerId,
  );
}

/**
 * Settles a reserved or unknown_hold budget entry:
 * - `succeeded` WITH `actualCents`: `status = 'settled'`, `settled_cents = actualCents`.
 * - `succeeded` WITHOUT `actualCents`: `status = 'settled_estimated'`, `settled_cents = NULL`
 *   (NEVER fabricates provider actual billed cents from a quote; still counts `quoted_cents` toward budget cap).
 * - `failed`: releases reservation (0 settled).
 * - `unknown`: transitions to `unknown_hold` with `settled_cents = NULL` (NEVER estimated as paid!).
 */
export function settleBudgetEntry(
  db: SqliteDriver,
  ledgerId: string,
  outcome: "succeeded" | "failed" | "unknown",
  options?: {
    actualCents?: number;
    reconciledEstimatedCents?: number;
    remoteTaskId?: string | null;
    note?: string;
  },
): BudgetLedgerEntry {
  const now = new Date().toISOString();
  return db.transaction(() => {
    const row = db.get<Record<string, unknown>>(`SELECT * FROM budget_ledger WHERE id = ?`, ledgerId);
    if (!row) throw new Error("找不到预算台账记录");
    const quoted = Number(row.quoted_cents ?? 0);
    const prevReserved = Number(row.reserved_cents ?? quoted);

    if (outcome === "succeeded") {
      if (options?.actualCents !== undefined && Number.isFinite(options.actualCents)) {
        const settled = Math.max(0, Math.round(options.actualCents));
        db.run(
          `UPDATE budget_ledger
           SET status = 'settled', reserved_cents = 0, settled_cents = ?,
               remote_task_id = COALESCE(?, remote_task_id),
               note = COALESCE(?, note), updated_at = ?
           WHERE id = ?`,
          settled,
          options?.remoteTaskId ?? null,
          options?.note ?? null,
          now,
          ledgerId,
        );
      } else {
        const nextQuoted =
          options?.reconciledEstimatedCents !== undefined &&
          Number.isFinite(options.reconciledEstimatedCents)
            ? Math.max(0, Math.round(options.reconciledEstimatedCents))
            : quoted;
        db.run(
          `UPDATE budget_ledger
           SET status = 'settled_estimated', quoted_cents = ?, reserved_cents = 0, settled_cents = NULL,
               remote_task_id = COALESCE(?, remote_task_id),
               note = COALESCE(?, note), updated_at = ?
           WHERE id = ?`,
          nextQuoted,
          options?.remoteTaskId ?? null,
          options?.note ?? "远端已完成（服务商未返回实付金额，按预估占用预算额度，请以实际账单为准）",
          now,
          ledgerId,
        );
      }
    } else if (outcome === "failed") {
      db.run(
        `UPDATE budget_ledger
         SET status = 'released', reserved_cents = 0, settled_cents = 0,
             remote_task_id = COALESCE(?, remote_task_id),
             note = COALESCE(?, note), updated_at = ?
         WHERE id = ?`,
        options?.remoteTaskId ?? null,
        options?.note ?? null,
        now,
        ledgerId,
      );
    } else {
      db.run(
        `UPDATE budget_ledger
         SET status = 'unknown_hold', reserved_cents = ?, settled_cents = NULL,
             dispatched_to_network = 1,
             remote_task_id = COALESCE(?, remote_task_id),
             note = COALESCE(?, note), updated_at = ?
         WHERE id = ?`,
        prevReserved || quoted,
        options?.remoteTaskId ?? null,
        options?.note ?? "结果待查（UNKNOWN），未按已扣费估算，须先查单核实",
        now,
        ledgerId,
      );
    }
    const updated = db.get<Record<string, unknown>>(`SELECT * FROM budget_ledger WHERE id = ?`, ledgerId);
    return rowToLedgerEntry(updated!);
  });
}

/**
 * F16 Crash-Restart Recovery Matrix (Cases A / B / C):
 * - Case A: The exact generating job was completed before its reservation was settled -> `skip_already_done` (0 redo!)
 * - Case B: Already dispatched to network (`dispatched_to_network = 1` or `unknown_hold`):
 *   - Has `remote_task_id` -> `get_only_query` (GET-only recovery, NEVER re-POST!)
 *   - No `remote_task_id` -> `blocked_pending_verification` (user must verify upstream billing)
 * - Case C: Approved & reserved locally but NEVER dispatched (`dispatched_to_network = 0`) ->
 *   `resumable_if_zero_drift` (legacy action name, release unsent reservation only)
 */
export function classifyCrashRecoveryMatrix(
  db: SqliteDriver,
  projectId: string,
): CrashRecoveryItem[] {
  const rows = db.all<Record<string, unknown>>(
    `SELECT * FROM budget_ledger
     WHERE project_id = ? AND status IN ('reserved', 'unknown_hold')
     ORDER BY created_at ASC`,
    projectId,
  );
  const items: CrashRecoveryItem[] = [];

  for (const raw of rows) {
    const entry = rowToLedgerEntry(raw);
    if (isActiveReservation(projectId, entry.id)) continue;
    // A manual import or another attempt on this shot proves nothing about this request.
    // Older databases may have committed the job immediately before a crash during settlement.
    if (entry.jobId && entry.dispatchedToNetwork) {
      const completed = db.get<{ id: string }>(
        `SELECT id FROM jobs WHERE id = ? AND project_id = ? AND shot_id IS ?
         AND kind = ? AND input_sha256 = ? AND status = 'succeeded'`,
        entry.jobId,
        projectId,
        entry.shotId,
        entry.kind,
        entry.inputSha256,
      );
      if (completed) {
        items.push({
          ledgerId: entry.id,
          jobId: entry.jobId,
          shotId: entry.shotId,
          kind: entry.kind,
          action: "skip_already_done",
          remoteTaskId: entry.remoteTaskId,
          inputSha256: entry.inputSha256,
          reason: "本次任务已有完成记录，不会再次提交。",
        });
        continue;
      }
    }

    // Check Case B: already sent to network or in unknown_hold
    if (entry.dispatchedToNetwork || entry.status === "unknown_hold") {
      if (entry.remoteTaskId) {
        items.push({
          ledgerId: entry.id,
          jobId: entry.jobId,
          shotId: entry.shotId,
          kind: entry.kind,
          action: "get_only_query",
          remoteTaskId: entry.remoteTaskId,
          inputSha256: entry.inputSha256,
          reason: `远端已受理（任务号 ${entry.remoteTaskId}），仅允许 GET 查单找回，严禁重发 POST。`,
        });
      } else {
        items.push({
          ledgerId: entry.id,
          jobId: entry.jobId,
          shotId: entry.shotId,
          kind: entry.kind,
          action: "blocked_pending_verification",
          remoteTaskId: null,
          inputSha256: entry.inputSha256,
          reason: "请求已发出但崩溃前未取得远端任务号，已冻结自动重发，请人工核对服务商后台后再决定。",
        });
      }
      continue;
    }

    // Case C: reserved locally before network send -> release only, never dispatch
    items.push({
      ledgerId: entry.id,
      jobId: entry.jobId,
      shotId: entry.shotId,
      kind: entry.kind,
      action: "resumable_if_zero_drift",
      remoteTaskId: null,
      inputSha256: entry.inputSha256,
      reason: "中断前尚未发出，可释放预占。再次生成需要重新确认。",
    });
  }

  return items;
}
