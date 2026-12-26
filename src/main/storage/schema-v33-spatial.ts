import type { SqliteDriver } from "./sqlite-driver";

/**
 * v3.3 Spatial area SQLite migrations (appended after v3.2.0_023 in V3_PRODUCTION_MIGRATIONS).
 * Migration keys owned exclusively by spatial: v3.3.0_026_*, v3.3.0_027_*.
 * All tables use project_id ON DELETE CASCADE and omit hard FKs to scenes/shots so
 * deleting projects cleans up cleanly while missing/edited shots remain auditable without silent data loss.
 */
export const V33_SPATIAL_MIGRATIONS: ReadonlyArray<{
  version: string;
  description: string;
  apply: (db: SqliteDriver) => void;
}> = [
  {
    version: "v3.3.0_026_spatial_profiles_and_relations",
    description:
      "Create scene_spatial_profiles (R52 door axis, occluders, primary axis, evidence kind, version) and shot_relations (R54 relation types, intentional exceptions, evidence)",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS scene_spatial_profiles (
          scene_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          door_axis_json TEXT NOT NULL DEFAULT '[]',
          occluders_json TEXT NOT NULL DEFAULT '[]',
          primary_axis_json TEXT NOT NULL DEFAULT '{}',
          intentional_axis_crossings_json TEXT NOT NULL DEFAULT '[]',
          evidence_kind TEXT NOT NULL DEFAULT 'unknown',
          evidence_note TEXT NOT NULL DEFAULT '',
          version INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_scene_spatial_profiles_project
          ON scene_spatial_profiles(project_id);

        CREATE TABLE IF NOT EXISTS shot_relations (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          from_shot_id TEXT NOT NULL,
          to_shot_id TEXT NOT NULL,
          relation_type TEXT NOT NULL,
          action_handoff TEXT NOT NULL DEFAULT '',
          return_to_shot_id TEXT,
          time_jump_label TEXT NOT NULL DEFAULT '',
          intentional_exception INTEGER NOT NULL DEFAULT 0,
          exception_reason TEXT NOT NULL DEFAULT '',
          evidence_kind TEXT NOT NULL DEFAULT 'unknown',
          evidence_note TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_shot_relations_project
          ON shot_relations(project_id);
        CREATE INDEX IF NOT EXISTS idx_shot_relations_from
          ON shot_relations(project_id, from_shot_id);
        CREATE INDEX IF NOT EXISTS idx_shot_relations_to
          ON shot_relations(project_id, to_shot_id);
      `);
    },
  },
  {
    version: "v3.3.0_027_shot_motion_reviews",
    description:
      "Create shot_motion_reviews (R56 source motion classification, primary executor, overlay authorization, take/hash binding)",
    apply: createShotMotionReviews,
  },
];

function createShotMotionReviews(db: SqliteDriver): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS shot_motion_reviews (
      shot_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      take_id TEXT NOT NULL,
      media_sha256 TEXT NOT NULL,
      basis TEXT NOT NULL DEFAULT '',
      source_motion_type TEXT NOT NULL DEFAULT 'none',
      primary_executor TEXT NOT NULL DEFAULT 'source_video_motion',
      overlay_approved INTEGER NOT NULL DEFAULT 0,
      approval_note TEXT NOT NULL DEFAULT '',
      reviewed_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_shot_motion_reviews_project
      ON shot_motion_reviews(project_id);
  `);
}

/**
 * Remote 041 stored still/moving/unknown in a required source_motion column.
 * Migration 031 added source_motion_type but left the old NOT NULL in place.
 * Rebuild inside the migration transaction so both fresh and already-upgraded
 * projects accept the columns used by saveShotMotionReview.
 */
export function reconcileRemoteMotionReviews(db: SqliteDriver): void {
  const cols = db.all<{ name: string }>("PRAGMA table_info(shot_motion_reviews)");
  if (!cols.some((column) => column.name === "source_motion")) return;

  db.exec(`
    ALTER TABLE shot_motion_reviews RENAME TO shot_motion_reviews__remote_041;
    DROP INDEX IF EXISTS idx_shot_motion_reviews_project;
  `);
  createShotMotionReviews(db);
  db.exec(`
    INSERT INTO shot_motion_reviews (
      shot_id, project_id, take_id, media_sha256, basis,
      source_motion_type, primary_executor, overlay_approved, approval_note, reviewed_at
    )
    SELECT shot_id, project_id, take_id, media_sha256, basis,
      CASE source_motion
        WHEN 'still' THEN 'none'
        WHEN 'moving' THEN 'source_video_motion'
        ELSE source_motion_type
      END,
      CASE primary_executor
        WHEN 'source' THEN 'source_video_motion'
        WHEN 'model' THEN 'model_camera_move'
        WHEN 'post' THEN 'post_motion'
        ELSE primary_executor
      END,
      CASE WHEN source_motion = 'unknown' OR TRIM(basis) = '' THEN 0 ELSE overlay_approved END,
      approval_note, reviewed_at
    FROM shot_motion_reviews__remote_041;
    DROP TABLE shot_motion_reviews__remote_041;
  `);
}
