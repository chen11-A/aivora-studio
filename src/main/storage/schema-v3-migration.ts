import { backfillDecoupledShotSeamColumns } from "./shot-seam-storage";
import type { SqliteDriver } from "./sqlite-driver";
import { V33_EXPORT_MIGRATIONS } from "./schema-v33-export";
import { V33_DIRECTOR_MIGRATIONS } from "./schema-v33-director";
import { V33_SPATIAL_MIGRATIONS } from "./schema-v33-spatial";
import { V33_SAFETY_MIGRATIONS } from "./schema-v33-safety";
import { V33_STORY_MIGRATIONS } from "./schema-v33-story";

export const V3_PRODUCTION_MIGRATIONS: ReadonlyArray<{
  version: string;
  description: string;
  apply: (db: SqliteDriver) => void;
}> = [
  {
    version: "v3.0.0_019_variants_voice_turns_overrides",
    description:
      "Add nullable variants_json & voice_profile_json on assets (Base-Look costume variants & custom voice cloning), plus dialogue_turns_json, asset_variant_map_json & model_override_json on shots",
    apply: (db) => {
      const assetCols = new Set(
        db.all<{ name: string }>("PRAGMA table_info(assets)").map((c) => c.name),
      );
      if (!assetCols.has("variants_json")) db.exec("ALTER TABLE assets ADD COLUMN variants_json TEXT");
      if (!assetCols.has("voice_profile_json")) db.exec("ALTER TABLE assets ADD COLUMN voice_profile_json TEXT");
      const shotCols = new Set(
        db.all<{ name: string }>("PRAGMA table_info(shots)").map((c) => c.name),
      );
      if (!shotCols.has("dialogue_turns_json")) db.exec("ALTER TABLE shots ADD COLUMN dialogue_turns_json TEXT");
      if (!shotCols.has("asset_variant_map_json")) db.exec("ALTER TABLE shots ADD COLUMN asset_variant_map_json TEXT");
      if (!shotCols.has("model_override_json")) db.exec("ALTER TABLE shots ADD COLUMN model_override_json TEXT");
    },
  },
  {
    version: "v3.1.0_020_seam_continuity_audio_take_meta",
    description:
      "Decouple continuity_plan_json & seam_state_json from shots.performance_sheet_json, add explicit audio_mode on shots, and add rating/favorite/rejected/has_audio/width/height/job_id on takes",
    apply: (db) => {
      const shotCols = new Set(db.all<{ name: string }>("PRAGMA table_info(shots)").map((c) => c.name));
      if (!shotCols.has("continuity_plan_json")) db.exec("ALTER TABLE shots ADD COLUMN continuity_plan_json TEXT");
      if (!shotCols.has("seam_state_json")) db.exec("ALTER TABLE shots ADD COLUMN seam_state_json TEXT");
      if (!shotCols.has("audio_mode")) db.exec("ALTER TABLE shots ADD COLUMN audio_mode TEXT");

      const takeCols = new Set(db.all<{ name: string }>("PRAGMA table_info(takes)").map((c) => c.name));
      if (!takeCols.has("job_id")) db.exec("ALTER TABLE takes ADD COLUMN job_id TEXT");
      if (!takeCols.has("rating")) db.exec("ALTER TABLE takes ADD COLUMN rating INTEGER NOT NULL DEFAULT 0");
      if (!takeCols.has("favorite")) db.exec("ALTER TABLE takes ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0");
      if (!takeCols.has("rejected")) db.exec("ALTER TABLE takes ADD COLUMN rejected INTEGER NOT NULL DEFAULT 0");
      if (!takeCols.has("has_audio")) db.exec("ALTER TABLE takes ADD COLUMN has_audio INTEGER");
      if (!takeCols.has("width")) db.exec("ALTER TABLE takes ADD COLUMN width INTEGER");
      if (!takeCols.has("height")) db.exec("ALTER TABLE takes ADD COLUMN height INTEGER");

      backfillDecoupledShotSeamColumns(db);
    },
  },
  {
    version: "v3.2.0_021_director_and_dialogue_guard",
    description:
      "Persist dialogue adaptation approvals, speech turn jobs, director proposal baselines, scene cache/attempts, and immutable director attempt reviews",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS dialogue_adaptation_approvals (
          shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
          proposal_id TEXT NOT NULL,
          input_digest TEXT NOT NULL,
          approved_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS speech_turn_jobs (
          approval_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          shot_id TEXT NOT NULL REFERENCES shots(id) ON DELETE CASCADE,
          input_hash TEXT NOT NULL,
          ledger_id TEXT NOT NULL REFERENCES budget_ledger(id),
          status TEXT NOT NULL,
          media_path TEXT,
          media_sha256 TEXT,
          PRIMARY KEY (approval_id, turn_id)
        );

        CREATE TABLE IF NOT EXISTS director_proposal_baselines (
          proposal_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          episode_id TEXT NOT NULL,
          proposal_digest TEXT NOT NULL,
          snapshot_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS director_scene_cache (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          episode_id TEXT NOT NULL,
          input_digest TEXT NOT NULL,
          content_json TEXT NOT NULL,
          content_digest TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (project_id, episode_id, input_digest)
        );

        CREATE TABLE IF NOT EXISTS director_scene_attempts (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          episode_id TEXT NOT NULL,
          input_digest TEXT NOT NULL,
          scene_label TEXT NOT NULL DEFAULT '',
          model_label TEXT NOT NULL DEFAULT '',
          ledger_id TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (project_id, episode_id, input_digest)
        );

        CREATE TABLE IF NOT EXISTS director_attempt_reviews (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          original_project_id TEXT NOT NULL DEFAULT '',
          episode_id TEXT NOT NULL,
          input_digest TEXT NOT NULL,
          scene_label TEXT NOT NULL,
          model_label TEXT NOT NULL,
          ledger_id TEXT,
          original_created_at TEXT NOT NULL,
          reviewed_at TEXT NOT NULL,
          charge_outcome TEXT NOT NULL DEFAULT 'no_charge',
          declared_cents INTEGER,
          ledger_snapshot TEXT NOT NULL DEFAULT ''
        );

        CREATE TRIGGER IF NOT EXISTS director_review_no_update
        BEFORE UPDATE OF episode_id, input_digest, scene_label, model_label, ledger_id, original_created_at, reviewed_at, charge_outcome, declared_cents, ledger_snapshot, original_project_id
        ON director_attempt_reviews
        BEGIN
          SELECT RAISE(ABORT, 'director review is immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS director_review_no_delete
        BEFORE DELETE ON director_attempt_reviews
        BEGIN
          SELECT RAISE(ABORT, 'director review is immutable');
        END;
      `);
    },
  },
  {
    version: "v3.2.0_022_budget_hard_freeze_and_reviews",
    description:
      "Add hard_freeze explicit budget lock flag on budget_policies and immutable budget_manual_reviews evidence table",
    apply: (db) => {
      const policyCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(budget_policies)`).map((c) => c.name),
      );
      if (!policyCols.has("hard_freeze")) {
        db.exec(`ALTER TABLE budget_policies ADD COLUMN hard_freeze INTEGER NOT NULL DEFAULT 0`);
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS budget_manual_reviews (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          ledger_id TEXT NOT NULL UNIQUE,
          ledger_snapshot_json TEXT NOT NULL,
          snapshot_sha256 TEXT NOT NULL,
          declared_cents INTEGER NOT NULL,
          evidence_note TEXT NOT NULL,
          reviewed_at TEXT NOT NULL
        );

        CREATE TRIGGER IF NOT EXISTS budget_manual_reviews_no_update
        BEFORE UPDATE ON budget_manual_reviews
        BEGIN
          SELECT RAISE(ABORT, 'budget review is immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS budget_manual_reviews_no_delete
        BEFORE DELETE ON budget_manual_reviews
        BEGIN
          SELECT RAISE(ABORT, 'budget review is immutable');
        END;
      `);
    },
  },
  {
    version: "v3.2.0_023_export_feedback_mcp_and_content_mode",
    description:
      "Persist project export options, shot feedback & AI turns/attempts, seam adoption undo, MCP change review/audit, and episode content_mode",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS project_export_options (
          project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL,
          options_json TEXT NOT NULL,
          content_sha256 TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS shot_feedback (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          shot_id TEXT NOT NULL,
          episode_id TEXT NOT NULL,
          record_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS shot_feedback_ai_turns (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          shot_id TEXT NOT NULL,
          parent_id TEXT,
          feedback_id TEXT,
          record_json TEXT NOT NULL,
          accepted_at TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS shot_feedback_ai_attempts (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          shot_id TEXT NOT NULL,
          input_hash TEXT NOT NULL,
          request_json TEXT NOT NULL,
          status TEXT NOT NULL,
          turn_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS seam_adoption_undo (
          candidate_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          episode_id TEXT NOT NULL,
          before_json TEXT NOT NULL,
          after_digest TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS mcp_change_reviews (
          id TEXT PRIMARY KEY,
          origin_project_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          object_id TEXT NOT NULL,
          input_json TEXT NOT NULL,
          preview_json TEXT NOT NULL,
          basis_sha256 TEXT NOT NULL,
          status TEXT NOT NULL,
          before_json TEXT,
          after_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS mcp_change_audit (
          id TEXT PRIMARY KEY,
          origin_project_id TEXT NOT NULL,
          change_id TEXT NOT NULL,
          action TEXT NOT NULL,
          details_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TRIGGER IF NOT EXISTS mcp_audit_no_update
        BEFORE UPDATE ON mcp_change_audit
        BEGIN
          SELECT RAISE(ABORT, 'MCP audit is immutable');
        END;

        CREATE TRIGGER IF NOT EXISTS mcp_audit_no_delete
        BEFORE DELETE ON mcp_change_audit
        BEGIN
          SELECT RAISE(ABORT, 'MCP audit is immutable');
        END;
      `);

      const episodeCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(episodes)`).map((c) => c.name),
      );
      if (!episodeCols.has("content_mode")) {
        db.exec(`ALTER TABLE episodes ADD COLUMN content_mode TEXT NOT NULL DEFAULT 'legacy'`);
      }
    },
  },
  ...V33_STORY_MIGRATIONS,
  ...V33_SPATIAL_MIGRATIONS,
  ...V33_SAFETY_MIGRATIONS,
  ...V33_EXPORT_MIGRATIONS,
  ...V33_DIRECTOR_MIGRATIONS,
];

