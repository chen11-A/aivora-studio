import type { BudgetSummaryView } from "../../shared/types/budget";
import type { SqliteDriver } from "../storage/sqlite-driver";

export type BudgetSummary = {
  projectId: string;
  maxBudgetCents: number;
  /** Strictly confirmed actual billed cents reported by providers (NEVER fabricated from quotes). */
  settledCents: number;
  /** Completed actions where provider did not return actual bill (tracked by estimate, counts toward cap). */
  estimatedSettledCents: number;
  reservedCents: number;
  unknownHoldCents: number;
  unknownHoldCount: number;
  remainingCents: number | null;
  hardFreeze: boolean;
  creditsOnly?: boolean;
  fundingChangedAt?: string | null;
};

export function setProjectBudgetCap(
  db: SqliteDriver,
  projectId: string,
  maxBudgetCents: number,
  optionsOrCurrency: string | { currency?: string; hardFreeze?: boolean } = "USD",
  hardFreezeArg?: boolean,
): BudgetSummaryView {
  const now = new Date().toISOString();
  const currency =
    typeof optionsOrCurrency === "string"
      ? optionsOrCurrency
      : (optionsOrCurrency.currency ?? "USD");
  const hardFreeze =
    typeof optionsOrCurrency === "object" && optionsOrCurrency !== null
      ? Boolean(optionsOrCurrency.hardFreeze)
      : Boolean(hardFreezeArg);

  db.run(
    `INSERT INTO budget_policies (project_id, max_budget_cents, currency, hard_freeze, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET
       max_budget_cents = excluded.max_budget_cents,
       currency = excluded.currency,
       hard_freeze = excluded.hard_freeze,
       updated_at = excluded.updated_at`,
    projectId,
    Math.max(0, Math.round(maxBudgetCents)),
    currency,
    hardFreeze ? 1 : 0,
    now,
  );
  return getProjectBudgetSummary(db, projectId);
}

/**
 * Full-DB budget summary (ZERO `LIMIT 50` blindspot):
 * - `settledCents` counts ONLY provider-confirmed actual billed cents (`status = 'settled'`).
 * - `estimatedSettledCents` tracks completed calls without provider billing echo (`status = 'settled_estimated'`).
 * - `unknownHoldCents` tracks uncertain/in-flight failures (`status = 'unknown_hold'`).
 * - All four (`settled + estimatedSettled + reserved + unknownHold`) count toward budget-cap headroom.
 * - `maxBudgetCents === 0 && !hardFreeze` means unlimited (no cap); `hardFreeze === true` freezes all new paid dispatches.
 */
export function getProjectBudgetSummary(db: SqliteDriver, projectId: string): BudgetSummary {
  const policy = db.get<{ max_budget_cents: number; hard_freeze?: number; credits_only?: number; funding_changed_at?: string | null }>(
    `SELECT * FROM budget_policies WHERE project_id = ?`,
    projectId,
  );
  const maxBudgetCents = Number(policy?.max_budget_cents ?? 0);
  const hardFreeze = Number(policy?.hard_freeze ?? 0) === 1;
  const agg = db.get<{
    settled: number | null;
    estimated_settled: number | null;
    reserved: number | null;
    unknown_hold: number | null;
    unknown_count: number | null;
  }>(
    `SELECT
       SUM(CASE WHEN status = 'settled' THEN COALESCE(settled_cents, 0) ELSE 0 END) AS settled,
       SUM(CASE WHEN status = 'settled_estimated' THEN quoted_cents ELSE 0 END) AS estimated_settled,
       SUM(CASE WHEN status = 'reserved' THEN reserved_cents ELSE 0 END) AS reserved,
       SUM(CASE WHEN status = 'unknown_hold' THEN reserved_cents ELSE 0 END) AS unknown_hold,
       SUM(CASE WHEN status = 'unknown_hold' THEN 1 ELSE 0 END) AS unknown_count
     FROM budget_ledger
     WHERE project_id = ?`,
    projectId,
  );
  const settledCents = Number(agg?.settled ?? 0);
  const estimatedSettledCents = Number(agg?.estimated_settled ?? 0);
  const reservedCents = Number(agg?.reserved ?? 0);
  const unknownHoldCents = Number(agg?.unknown_hold ?? 0);
  const unknownHoldCount = Number(agg?.unknown_count ?? 0);
  const committed = settledCents + estimatedSettledCents + reservedCents + unknownHoldCents;
  const remainingCents = maxBudgetCents > 0 ? Math.max(0, maxBudgetCents - committed) : (hardFreeze ? 0 : null);
  return {
    projectId,
    maxBudgetCents,
    settledCents,
    estimatedSettledCents,
    reservedCents,
    unknownHoldCents,
    unknownHoldCount,
    remainingCents,
    hardFreeze,
    creditsOnly: Boolean(policy?.credits_only),
    fundingChangedAt: policy?.funding_changed_at ?? null,
  };
}
