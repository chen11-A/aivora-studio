import { createHash, randomUUID } from "node:crypto";
import type {
  ConfirmUnknownTextLedgerReview,
  UnknownTextLedgerReview,
} from "../../shared/types/budget-manual-review";
import type { ProjectStore } from "../storage/project-store";
import { settleBudgetEntry } from "./budget-ledger";
import { isActiveReservation } from "./in-flight-generation";

type LedgerReviewRow = {
  id: string;
  project_id: string;
  kind: string;
  status: string;
  input_sha256: string;
  provider_label: string;
  model_id: string;
  note: string;
  created_at: string;
  updated_at: string;
  reserved_cents: number;
  quoted_cents: number;
  remote_task_id: string | null;
  dispatched_to_network: number;
  approval_id: string;
  dispatch_id: string;
  job_id: string | null;
  shot_id: string | null;
};

const LEDGER_REVIEW_FIELDS =
  "id, project_id, kind, status, input_sha256, provider_label, model_id, note, created_at, updated_at, reserved_cents, quoted_cents, remote_task_id, dispatched_to_network, approval_id, dispatch_id, job_id, shot_id";

function computeLedgerSnapshot(row: LedgerReviewRow): string {
  return createHash("sha256").update(JSON.stringify(row)).digest("hex");
}

/** Only orphan text and explicitly tagged direct masked edits can use this manual reconciliation. */
export function listUnknownTextLedgerReviews(
  projects: ProjectStore,
  projectId: string,
): UnknownTextLedgerReview[] {
  return projects.withProjectDb(projectId, (db) =>
    db
      .all<LedgerReviewRow>(
        `SELECT ${LEDGER_REVIEW_FIELDS} FROM budget_ledger
         WHERE project_id = ? AND status = 'unknown_hold' AND
           (kind = 'text' OR (kind = 'image' AND job_id IS NULL AND shot_id IS NOT NULL AND dispatch_id GLOB 'masked_edit_*'))
         ORDER BY created_at ASC, id ASC`,
        projectId,
      )
      .map((row) => ({
        ledgerId: row.id,
        snapshot: computeLedgerSnapshot(row),
        inputSha256: row.input_sha256,
        providerLabel: row.provider_label,
        modelId: row.model_id,
        note: row.note,
        createdAt: row.created_at,
        reservedCents: row.reserved_cents,
        remoteTaskId: row.remote_task_id,
        maskedEdit: row.kind === "image",
        membership: row.dispatch_id.startsWith("member_vision_"),
        active: isActiveReservation(projectId, row.id),
        unavailableReason: row.job_id
          ? `该账本关联任务 ${row.job_id}，请在任务队列核对。`
          : row.dispatched_to_network !== 1
            ? "缺少已派发记录，不能在此核对；请检查任务和账本。"
            : null,
      })),
  );
}

export function confirmUnknownTextLedgerReview(
  projects: ProjectStore,
  input: ConfirmUnknownTextLedgerReview,
): void {
  if (
    input.providerReviewed !== true ||
    input.amountDeclared !== true ||
    input.understandsRetryRisk !== true
  ) {
    throw new Error("请确认已向供应商核对、声明本笔金额并了解重复收费风险。");
  }
  if (
    !Number.isSafeInteger(input.declaredCents) ||
    input.declaredCents < 0 ||
    input.declaredCents > 100_000_000 ||
    typeof input.evidenceNote !== "string" ||
    input.evidenceNote.trim().length < 2 ||
    input.evidenceNote.length > 500
  ) {
    throw new Error("请输入核对依据及有效的非负美元金额。");
  }

  projects.withProjectDb(input.projectId, (db) =>
    db.transaction(() => {
      const row = db.get<LedgerReviewRow>(
        `SELECT ${LEDGER_REVIEW_FIELDS} FROM budget_ledger WHERE id = ? AND project_id = ?`,
        input.ledgerId,
        input.projectId,
      );
      if (
        !row ||
        (row.kind !== "text" && !(row.kind === "image" && row.shot_id && row.dispatch_id.startsWith("masked_edit_"))) ||
        row.status !== "unknown_hold" ||
        row.dispatched_to_network !== 1 ||
        row.job_id ||
        computeLedgerSnapshot(row) !== input.snapshot
      ) {
        throw new Error("账本记录已变化或不支持此核对，请刷新后重试。");
      }
      if (isActiveReservation(input.projectId, input.ledgerId)) {
        throw new Error("该请求仍在处理，不能核对或重发。");
      }

      const membership = row.dispatch_id.startsWith("member_vision_");
      if (membership && (row.quoted_cents !== 0 || row.reserved_cents !== 0 || input.declaredCents !== 0))
        throw new Error("套餐额度核对不能填入 API 金额。");
      db.run(
        `INSERT INTO budget_manual_reviews
          (id, project_id, ledger_id, ledger_snapshot_json, snapshot_sha256, declared_cents, evidence_note, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        `budget_review_${randomUUID()}`,
        input.projectId,
        row.id,
        JSON.stringify(row),
        input.snapshot,
        input.declaredCents,
        input.evidenceNote.trim(),
        new Date().toISOString(),
      );

      if (membership) {
        db.run("UPDATE budget_ledger SET status='settled',settled_cents=NULL,note=?,updated_at=? WHERE id=?",
          "已人工核对 ChatGPT 套餐用量，未记录 API 费用。", new Date().toISOString(), row.id);
        return;
      }
      settleBudgetEntry(db, row.id, "succeeded", {
        reconciledEstimatedCents: input.declaredCents,
        note: "用户声明已向供应商核对金额；非供应商账单证明，详见人工核对审计。",
      });
    }),
  );
}
