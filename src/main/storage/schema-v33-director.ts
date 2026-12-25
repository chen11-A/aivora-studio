import type { SqliteDriver } from "./sqlite-driver";

/** v3.3 Director area SQLite migrations (appended after v3.2.0_023 in V3_PRODUCTION_MIGRATIONS). */
export const V33_DIRECTOR_MIGRATIONS: ReadonlyArray<{
  version: string;
  description: string;
  apply: (db: SqliteDriver) => void;
}> = [
  {
    version: "v3.3.0_030_director_v33_records",
    description:
      "Persist read-only archives for migrated legacy director undo records, author character provenance, and cross-shot split dialogue approval digests",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS director_undo_readonly_archives (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
          undo_token TEXT NOT NULL UNIQUE,
          source_status TEXT NOT NULL,
          reason TEXT NOT NULL,
          readonly_snapshot_json TEXT NOT NULL,
          migrated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_director_undo_readonly_ep
          ON director_undo_readonly_archives(project_id, episode_id, migrated_at DESC);

        CREATE TABLE IF NOT EXISTS director_character_provenance (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
          character_name TEXT NOT NULL,
          provenance TEXT NOT NULL,
          resolution_action TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_director_char_prov_project
          ON director_character_provenance(project_id, asset_id);

        CREATE TABLE IF NOT EXISTS director_split_dialogue_approvals (
          shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
          episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
          paragraph_index INTEGER NOT NULL,
          group_digest TEXT NOT NULL,
          proposal_id TEXT NOT NULL,
          approved_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_director_split_dlg_ep
          ON director_split_dialogue_approvals(episode_id, paragraph_index);
      `);
    },
  },
];
