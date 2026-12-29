import { createHash, randomUUID } from "node:crypto";
import type {
  InterruptedDirectorScene,
  ResolveInterruptedDirectorScene,
} from "../../shared/types/director-recovery";
import type { ProjectStore } from "../storage/project-store";
import type { SqliteDriver } from "../storage/sqlite-driver";

type AttemptRow = {
  input_digest: string;
  scene_label: string;
  model_label: string;
  created_at: string;
  ledger_id: string | null;
  status: string | null;
  dispatched_to_network: number | null;
  reserved_cents: number | null;
  quoted_cents: number | null;
  settled_cents: number | null;
  updated_at: string | null;
  review_id: string | null;
  declared_cents: number | null;
  reviewed_at: string | null;
};

function rowsInDb(db: SqliteDriver, projectId: string, episodeId: string): AttemptRow[] {
  return db.all<AttemptRow>(
    `SELECT a.input_digest, a.scene_label, a.model_label, a.created_at, a.ledger_id,
            l.status, l.dispatched_to_network, l.reserved_cents, l.quoted_cents,
            l.settled_cents, l.updated_at, r.id AS review_id, r.declared_cents, r.reviewed_at
     FROM director_scene_attempts a
     LEFT JOIN budget_ledger l ON l.id = a.ledger_id AND l.project_id = a.project_id
     LEFT JOIN budget_manual_reviews r ON r.ledger_id = l.id AND r.project_id = a.project_id
     WHERE a.project_id = ? AND a.episode_id = ?
     ORDER BY a.created_at`,
    projectId,
    episodeId,
  );
}

function ledgerSnapshot(row: AttemptRow): string | null {
  if (!row.ledger_id) return null;
  return createHash("sha256")
    .update(
      JSON.stringify([
        row.ledger_id,
        row.status,
        row.dispatched_to_network,
        row.reserved_cents,
        row.quoted_cents,
        row.settled_cents,
        row.updated_at,
        row.review_id,
        row.declared_cents,
        row.reviewed_at,
      ]),
    )
    .digest("hex");
}

export function listInterruptedDirectorScenes(
  projects: ProjectStore,
  projectId: string,
  episodeId: string,
  active: boolean,
): InterruptedDirectorScene[] {
  return projects.withProjectDb(projectId, (db) => {
    if (!db.get("SELECT id FROM episodes WHERE id = ? AND project_id = ?", episodeId, projectId)) {
      throw new Error("分集不属于当前作品");
    }
    return rowsInDb(db, projectId, episodeId).map((row) => ({
      inputDigest: row.input_digest,
      sceneLabel: row.scene_label || "旧版记录：场次未知",
      modelLabel: row.model_label || "模型未知",
      createdAt: row.created_at,
      ledgerId: row.ledger_id,
      ledgerStatus: row.status,
      dispatched: row.dispatched_to_network === null ? null : Boolean(row.dispatched_to_network),
      reservedCents: row.reserved_cents,
      active,
      quotedCents: row.quoted_cents,
      settledCents: row.settled_cents,
      declaredCents: row.declared_cents,
      ledgerSnapshot: ledgerSnapshot(row),
    }));
  });
}

export function resolveInterruptedDirectorScene(
  projects: ProjectStore,
  input: ResolveInterruptedDirectorScene,
  active: boolean,
): { ok: boolean; message: string } {
  if (active) {
    throw new Error("本集拆镜仍在运行，不能解除进行中的请求。");
  }
  if (
    input.providerReviewed !== true ||
    input.understandsRetryRisk !== true ||
    !["no_charge", "paid", "unknown"].includes(input.chargeOutcome)
  ) {
    throw new Error("请确认已核对供应商、费用结果和重试风险。");
  }
  if (
    input.chargeOutcome === "no_charge"
      ? input.confirmedNoCharge !== true
      : input.confirmedAdditionalCharge !== true
  ) {
    throw new Error("请确认未扣费，或明确同意重新生成可能再次收费。");
  }

  projects.withProjectDb(input.projectId, (db) =>
    db.transaction(() => {
      const row = db.get<{
        scene_label: string;
        model_label: string;
        ledger_id: string | null;
        created_at: string;
      }>(
        `SELECT scene_label, model_label, ledger_id, created_at FROM director_scene_attempts
         WHERE project_id = ? AND episode_id = ? AND input_digest = ?`,
        input.projectId,
        input.episodeId,
        input.inputDigest,
      );
      if (!row || row.created_at !== input.expectedCreatedAt) {
        throw new Error("待核记录已变化，请重新读取。");
      }
      const current = rowsInDb(db, input.projectId, input.episodeId).find(
        (item) => item.input_digest === input.inputDigest,
      )!;
      const snapshot = ledgerSnapshot(current);
      if (snapshot !== input.expectedLedgerSnapshot) {
        throw new Error("账本状态已变化，请重新读取并确认。");
      }
      if (current.ledger_id && !current.status) {
        throw new Error("关联账本缺失，无法确认费用状态。");
      }
      if (current.status === "unknown_hold" || current.status === "reserved") {
        throw new Error("账本仍待核，请先逐条核对账本，不能解除场次标记。");
      }
      if (
        current.status === "settled" &&
        current.settled_cents !== null &&
        (current.settled_cents > 0
          ? input.chargeOutcome !== "paid"
          : input.chargeOutcome !== "no_charge")
      ) {
        throw new Error("声明费用与已确认账本金额不一致。");
      }
      if (
        current.review_id &&
        (current.status !== "settled_estimated" ||
          current.quoted_cents !== current.declared_cents ||
          (current.declared_cents === 0
            ? input.chargeOutcome !== "no_charge"
            : input.chargeOutcome !== "paid"))
      ) {
        throw new Error("声明费用与已核对账本不一致，请重新读取。");
      }

      db.run(
        `INSERT INTO director_attempt_reviews (
           id, project_id, episode_id, input_digest, scene_label, model_label, ledger_id,
           original_created_at, reviewed_at, charge_outcome, declared_cents, ledger_snapshot, original_project_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        `review_${randomUUID()}`,
        input.projectId,
        input.episodeId,
        input.inputDigest,
        row.scene_label,
        row.model_label,
        row.ledger_id,
        row.created_at,
        new Date().toISOString(),
        input.chargeOutcome,
        current.declared_cents,
        snapshot ?? "",
        input.projectId,
      );
      db.run(
        "DELETE FROM director_scene_attempts WHERE project_id = ? AND episode_id = ? AND input_digest = ?",
        input.projectId,
        input.episodeId,
        input.inputDigest,
      );
    }),
  );

  return { ok: true, message: "已记录核对凭证并解除场次中断标记" };
}
