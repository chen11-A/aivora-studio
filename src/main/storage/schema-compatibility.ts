import { V2_MIGRATIONS } from "./schema-v2-migration";
import type { SqliteDriver } from "./sqlite-driver";

/**
 * Known migration keys produced by the parallel remote v3.1/v3.2 branch (`3d85319`).
 * Projects created or opened on that lineage are reconciled idempotently by
 * `v3.3.0_031_reconcile_remote_lineage_and_indexes` instead of being locked read-only.
 */
export const COMPATIBLE_REMOTE_V31_MIGRATIONS: ReadonlyArray<string> = [
  "v3.1.1_021_dialogue_adaptation_approvals",
  "v3.1.2_022_speech_turn_jobs",
  "v3.1.1_023_director_proposal_baselines",
  "v3.1.4_025_visual_spec_versions",
  "v3.1.5_026_first_frame_critical_review",
  "v3.1.5_027_project_export_options",
  "v3.1.6_028_take_visual_spec_provenance",
  "v3.1.7_029_shot_feedback",
  "v3.1.8_030_seam_adoption_undo",
  "v3.1.9_031_shot_feedback_ai_turns",
  "v3.2.0_032_story_fact_events",
  "v3.2.1_033_shot_feedback_ai_attempts",
  "v3.2.2_034_story_fact_shot_bindings",
  "v3.2.3_035_director_scene_cache",
  "v3.2.4_036_director_attempt_review",
  "v3.2.5_037_budget_manual_reviews",
  "v3.2.6_038_director_review_outcome",
  "v3.2.7_039_mcp_change_reviews",
  "v3.2.8_040_episode_content_mode",
  "v3.2.9_041_motion_reviews",
  "v3.2.10_042_hot_lookup_indexes",
];

/** Unknown migration keys may represent a newer writer; never infer compatibility from the key's version. */
export function hasUnknownProjectMigrations(db: SqliteDriver): boolean {
  if (!db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")) return false;
  const known = new Set([
    ...V2_MIGRATIONS.map((migration) => migration.version),
    ...COMPATIBLE_REMOTE_V31_MIGRATIONS,
  ]);
  return db.all<{ version: string }>("SELECT version FROM schema_migrations").some((row) => !known.has(row.version));
}

export function assertKnownProjectMigrations(db: SqliteDriver): void {
  if (hasUnknownProjectMigrations(db)) throw new Error("作品包含未知数据库迁移，已停止写入；请用较新版本打开或先复制完整目录。");
}
