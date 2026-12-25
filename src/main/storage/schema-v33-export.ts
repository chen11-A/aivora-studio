import type { SqliteDriver } from "./sqlite-driver";

/** v3.3 Export area SQLite migrations (appended after v3.2.0_023 in V3_PRODUCTION_MIGRATIONS). */
export const V33_EXPORT_MIGRATIONS: ReadonlyArray<{
  version: string;
  description: string;
  apply: (db: SqliteDriver) => void;
}> = [
  {
    version: "v3.3.0_029_export_visual_review_records",
    description:
      "Add shot_visual_review_records (digest-bound cropped visual reviews) and shot_timed_visual_reviews (timed SFX/overlay video bindings)",
    apply(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS shot_visual_review_records (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
          input_digest TEXT NOT NULL,
          sample_times_json TEXT NOT NULL DEFAULT '[]',
          trim_in_sec REAL NOT NULL DEFAULT 0,
          trim_out_sec REAL NOT NULL DEFAULT 0,
          local_only INTEGER NOT NULL DEFAULT 1,
          provider_label TEXT,
          score INTEGER,
          issues_json TEXT NOT NULL DEFAULT '[]',
          summary TEXT NOT NULL DEFAULT '',
          checked_at TEXT NOT NULL,
          PRIMARY KEY (project_id, shot_id)
        );
        CREATE INDEX IF NOT EXISTS idx_shot_visual_review_project
          ON shot_visual_review_records(project_id, shot_id);

        CREATE TABLE IF NOT EXISTS shot_timed_visual_reviews (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
          event_key TEXT NOT NULL,
          take_id TEXT NOT NULL,
          media_sha256 TEXT NOT NULL,
          snapshot_json TEXT NOT NULL,
          reviewed_at TEXT NOT NULL,
          PRIMARY KEY (project_id, shot_id, event_key)
        );
        CREATE INDEX IF NOT EXISTS idx_shot_timed_visual_reviews_project
          ON shot_timed_visual_reviews(project_id, shot_id);
      `);
    },
  },
];
