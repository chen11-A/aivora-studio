import { createHash, randomUUID } from "node:crypto";
import type { ConfirmMediaCharge, MediaChargePreview } from "../../shared/types/budget";
import { isXaiApiBase } from "../../shared/xai-api";
import type { SqliteDriver } from "../storage/sqlite-driver";
import { settleBudgetEntry } from "./budget-ledger";
import { activeJobIdsForProject, isActiveReservation } from "./in-flight-generation";
import type { LockedProviderSnapshot } from "./job-persistence";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");

type Row = {
  kind: "image" | "video";
  job_id: string;
  remote_task_id: string | null;
  provider_snapshot: string;
  model_id: string;
  provider_label: string;
  created_at: string;
  reserved_cents: number;
};

function eligible(db: SqliteDriver, projectId: string, ledgerId: string) {
  if (isActiveReservation(projectId, ledgerId)) return;
  const row = db.get<Row>(
    `SELECT l.*, j.provider_snapshot, j.updated_at AS job_updated FROM budget_ledger l
       JOIN jobs j ON j.id=l.job_id AND j.project_id=l.project_id AND j.kind=l.kind
         AND j.shot_id IS l.shot_id AND j.input_sha256=l.input_sha256
         AND j.idempotency_key=l.dispatch_id AND j.remote_task_id IS l.remote_task_id
      WHERE l.id=? AND l.project_id=? AND l.kind IN ('image','video')
        AND l.status='unknown_hold' AND l.settled_cents IS NULL AND l.dispatched_to_network=1 AND j.status='succeeded'`,
    ledgerId, projectId,
  );
  if (!row || activeJobIdsForProject(projectId).has(row.job_id)) return;
  const { provider_snapshot: raw, remote_task_id: remote, ...ledger } = row;
  let snap: LockedProviderSnapshot;
  try { snap = JSON.parse(raw); } catch { return; }
  if (snap?.source !== "provider" || snap.protocol !== "xai-official" ||
      snap.billingProject !== projectId || typeof snap.credentialGeneration !== "string" ||
      !snap.credentialGeneration || typeof snap.baseUrl !== "string" || !isXaiApiBase(snap.baseUrl) ||
      snap.modelId !== row.model_id || snap.providerLabel !== row.provider_label) return;

  // Keep the original request and any reference paths out of the audit copy.
  const evidence = JSON.stringify({ ...ledger, remoteRefSha256: remote ? digest(remote) : null, providerSnapshotSha256: digest(raw) });
  const preview: MediaChargePreview = {
    snapshot: digest(evidence), kind: row.kind, providerLabel: row.provider_label,
    modelId: row.model_id, connectionTag: snap.credentialGeneration.slice(0, 8),
    createdAt: row.created_at, reservedCents: row.reserved_cents,
  };
  return { evidence, preview };
}

export function previewMediaCharge(db: SqliteDriver, projectId: string, ledgerId: string) {
  return eligible(db, projectId, ledgerId)?.preview;
}

export function confirmMediaCharge(db: SqliteDriver, input: ConfirmMediaCharge): void {
  if (typeof input.projectId !== "string" || !input.projectId || typeof input.ledgerId !== "string" ||
      !input.ledgerId || input.providerReviewed !== true || input.understandsRisk !== true ||
      !Number.isSafeInteger(input.declaredCents) || input.declaredCents < 0 || input.declaredCents > 100_000_000 ||
      typeof input.statementDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(input.statementDate) ||
      !Number.isFinite(Date.parse(input.statementDate)) ||
      new Date(input.statementDate).toISOString().slice(0, 10) !== input.statementDate) {
    throw new Error("请核对原账号、账单日期和本次费用，再确认暂记。");
  }
  db.transaction(() => {
    const current = eligible(db, input.projectId, input.ledgerId);
    if (!current || current.preview.snapshot !== input.snapshot)
      throw new Error("任务或账目已变化，请刷新后重新核对。");
    db.run(
      `INSERT INTO budget_manual_reviews
       (id, project_id, ledger_id, ledger_snapshot_json, snapshot_sha256, declared_cents, evidence_note, reviewed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "budget_review_" + randomUUID(), input.projectId, input.ledgerId, current.evidence, input.snapshot,
      input.declaredCents, "已人工核对原 xAI 账号账单，账单日期 " + input.statementDate, new Date().toISOString(),
    );
    settleBudgetEntry(db, input.ledgerId, "succeeded", {
      reconciledEstimatedCents: input.declaredCents,
      note: "人工核对后按申报金额暂记，未收到服务商金额回执。",
    });
  });
}
