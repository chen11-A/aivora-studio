import type { SqliteDriver } from "./sqlite-driver";

/** Tables owned by the safety area. They are bookkeeping, never media references. */
export const V33_SAFETY_JOURNAL_TABLES = ["asset_quarantine_journal", "shared_library_import_journal"] as const;

/** v3.3 Safety area SQLite migrations (appended after v3.2.0_023 in V3_PRODUCTION_MIGRATIONS). */
export const V33_SAFETY_MIGRATIONS: ReadonlyArray<{
  version: string;
  description: string;
  apply: (db: SqliteDriver) => void;
}> = [
  {
    version: "v3.3.0_028_asset_quarantine_journal",
    description: "R05/R58: move-first asset quarantine journal and shared-library import provenance",
    apply: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS asset_quarantine_journal (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'asset',
        original_rel_path TEXT NOT NULL,
        quarantine_rel_path TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT NOT NULL DEFAULT '',
        file_identity TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        reason TEXT,
        restored_rel_path TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_asset_quarantine_journal_status ON asset_quarantine_journal (status, created_at)`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_asset_quarantine_journal_batch ON asset_quarantine_journal (batch_id)`);
      db.exec(`CREATE TABLE IF NOT EXISTS shared_library_import_journal (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'desktop',
        shared_asset_id TEXT NOT NULL,
        source_sha256 TEXT,
        dest_rel_path TEXT,
        dest_created INTEGER NOT NULL DEFAULT 0,
        asset_id TEXT NOT NULL,
        asset_action TEXT NOT NULL,
        prior_asset_json TEXT,
        status TEXT NOT NULL DEFAULT 'applied',
        message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_shared_library_import_journal_project ON shared_library_import_journal (project_id, created_at)`);
    },
  },
];

/** Idempotent guard for callers that may run before the project schema was upgraded (tests, old DBs). */
export function ensureV33SafetyTables(db: SqliteDriver): void {
  for (const migration of V33_SAFETY_MIGRATIONS) migration.apply(db);
}
