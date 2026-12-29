import type { SqliteDriver } from "./sqlite-driver";

/**
 * v3.3 Story area SQLite migrations (appended after v3.2.0_023 in V3_PRODUCTION_MIGRATIONS).
 * - Never alters `takes` (visual spec provenance lives in its own table so existing takes are never invalidated).
 * - Avoids BEFORE DELETE triggers on ON DELETE CASCADE tables so `DELETE FROM projects` always succeeds cleanly.
 */
export const V33_STORY_MIGRATIONS: ReadonlyArray<{
  version: string;
  description: string;
  apply: (db: SqliteDriver) => void;
}> = [
  {
    version: "v3.3.0_024_visual_spec_versions_and_provenance",
    description:
      "Create append-only visual_spec_versions (with frozen lock) and standalone take_visual_spec_provenance table",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS visual_spec_versions (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          scope_type TEXT NOT NULL CHECK (scope_type IN ('project', 'scene', 'shot')),
          scope_id TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          content_json TEXT NOT NULL,
          content_sha256 TEXT NOT NULL,
          reason TEXT NOT NULL DEFAULT '',
          frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1)),
          created_at TEXT NOT NULL,
          PRIMARY KEY (project_id, scope_type, scope_id, revision)
        );

        CREATE INDEX IF NOT EXISTS idx_visual_spec_versions_lookup
          ON visual_spec_versions (project_id, scope_type, scope_id, revision DESC);

        CREATE TRIGGER IF NOT EXISTS visual_spec_versions_append_only
        BEFORE UPDATE OF project_id, scope_type, scope_id, revision, content_json, content_sha256, reason, created_at
        ON visual_spec_versions
        BEGIN
          SELECT RAISE(ABORT, 'visual spec version content is append-only');
        END;

        CREATE TRIGGER IF NOT EXISTS visual_spec_versions_frozen_immutable
        BEFORE UPDATE OF frozen ON visual_spec_versions
        WHEN OLD.frozen = 1
        BEGIN
          SELECT RAISE(ABORT, 'frozen visual spec version cannot be modified');
        END;

        CREATE TABLE IF NOT EXISTS take_visual_spec_provenance (
          take_id TEXT PRIMARY KEY REFERENCES takes(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL,
          shot_id TEXT NOT NULL,
          effective_spec_digest TEXT NOT NULL,
          snapshot_json TEXT NOT NULL DEFAULT '',
          resolved_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_take_visual_spec_provenance_shot
          ON take_visual_spec_provenance (project_id, shot_id);
      `);
    },
  },
  {
    version: "v3.3.0_025_story_fact_events_and_bindings",
    description:
      "Create story_fact_events with active unique order index and story_fact_shot_bindings with author exception acknowledgements",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS story_fact_events (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          branch TEXT NOT NULL,
          story_order INTEGER NOT NULL CHECK (story_order >= 0),
          event_json TEXT NOT NULL,
          source_digest TEXT NOT NULL,
          created_at TEXT NOT NULL,
          superseded_by TEXT
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_story_fact_events_active_order
          ON story_fact_events (project_id, branch, story_order)
          WHERE superseded_by IS NULL;

        CREATE INDEX IF NOT EXISTS idx_story_fact_events_branch
          ON story_fact_events (project_id, branch, story_order);

        CREATE TABLE IF NOT EXISTS story_fact_shot_bindings (
          shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          branch TEXT NOT NULL,
          before_order INTEGER NOT NULL CHECK (before_order >= 0),
          snapshot_digest TEXT NOT NULL,
          acknowledged_exceptions_json TEXT NOT NULL DEFAULT '[]',
          updated_at TEXT NOT NULL
        );
      `);
    },
  },
];
