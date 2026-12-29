import type { SqliteDriver } from "./sqlite-driver";

export function addFundingPolicy(db: SqliteDriver) {
  const cols = db.all<{name: string}>("PRAGMA table_info(budget_policies)");
  if (!cols.some(c => c.name === "credits_only"))
    db.exec("ALTER TABLE budget_policies ADD COLUMN credits_only INTEGER NOT NULL DEFAULT 0");
  if (!cols.some(c => c.name === "funding_changed_at"))
    db.exec("ALTER TABLE budget_policies ADD COLUMN funding_changed_at TEXT");
}
