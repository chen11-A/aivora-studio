import { addFundingPolicy } from "./schema-funding";
import { installEndFrames } from "./end-frame-candidates";
import { installLocalRejectionJournal } from "./local-rejection";
import { installInkProtection } from "./ink-protection";
import { createVisualPins } from "./schema-visual-pins";
import { createCreativeJournal, createCreativeDetails } from "./creative-migration";
import { installCandidateVideoReviews } from "./candidate-video-reviews";
import { backfillDecoupledShotSeamColumns } from "./shot-seam-storage";
import type { SqliteDriver } from "./sqlite-driver";
import { V33_EXPORT_MIGRATIONS } from "./schema-v33-export";
import { V33_DIRECTOR_MIGRATIONS } from "./schema-v33-director";
import { reconcileRemoteMotionReviews, V33_SPATIAL_MIGRATIONS } from "./schema-v33-spatial";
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
  {
    version: "v3.3.0_031_reconcile_remote_lineage_and_indexes",
    description:
      "Reconcile databases upgraded from remote 3d85319 lineage (021-042), rebuild director_attempt_reviews without ON DELETE CASCADE conflict, backfill v3.3 columns, and add hot lookup indexes",
    apply: (db) => {
      // 1. Reconcile visual_spec_versions (remote 025 lacked `frozen` column)
      const vsCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(visual_spec_versions)`).map((c) => c.name),
      );
      if (vsCols.size > 0 && !vsCols.has("frozen")) {
        db.exec(
          `ALTER TABLE visual_spec_versions ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1))`,
        );
      }
      // 2. Reconcile story_fact_shot_bindings (remote 034 lacked `acknowledged_exceptions_json`)
      const sfbCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(story_fact_shot_bindings)`).map((c) => c.name),
      );
      if (sfbCols.size > 0 && !sfbCols.has("acknowledged_exceptions_json")) {
        db.exec(
          `ALTER TABLE story_fact_shot_bindings ADD COLUMN acknowledged_exceptions_json TEXT NOT NULL DEFAULT '[]'`,
        );
      }
      // 3. Reconcile shot_motion_reviews (remote 041 used `source_motion` without `source_motion_type` / `approval_note`)
      const mrCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(shot_motion_reviews)`).map((c) => c.name),
      );
      if (mrCols.size > 0) {
        if (!mrCols.has("source_motion_type")) {
          db.exec(
            `ALTER TABLE shot_motion_reviews ADD COLUMN source_motion_type TEXT NOT NULL DEFAULT 'none'`,
          );
          if (mrCols.has("source_motion")) {
            db.exec(`
              UPDATE shot_motion_reviews
              SET source_motion_type = CASE source_motion
                WHEN 'none' THEN 'none'
                WHEN 'source_video_motion' THEN 'source_video_motion'
                WHEN 'model_camera_move' THEN 'model_camera_move'
                WHEN 'post_motion' THEN 'post_motion'
                ELSE CASE WHEN TRIM(COALESCE(source_motion, '')) != '' THEN 'source_video_motion' ELSE 'none' END
              END
            `);
          }
        }
        if (!mrCols.has("approval_note")) {
          db.exec(
            `ALTER TABLE shot_motion_reviews ADD COLUMN approval_note TEXT NOT NULL DEFAULT ''`,
          );
        }
      }
      // 4. Reconcile director_attempt_reviews if created by remote 036+038 with conflicting ON DELETE CASCADE + BEFORE DELETE ABORT
      const darMeta = db.get<{ sql: string | null }>(
        `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'director_attempt_reviews'`,
      );
      if (darMeta?.sql && /ON\s+DELETE\s+CASCADE/i.test(darMeta.sql)) {
        const darCols = new Set(
          db.all<{ name: string }>(`PRAGMA table_info(director_attempt_reviews)`).map((c) => c.name),
        );
        const origProjExpr = darCols.has("original_project_id")
          ? `CASE WHEN COALESCE(original_project_id, '') != '' THEN original_project_id ELSE project_id END`
          : `project_id`;
        const chargeExpr = darCols.has("charge_outcome")
          ? `COALESCE(charge_outcome, 'no_charge')`
          : `'no_charge'`;
        const declaredExpr = darCols.has("declared_cents") ? `declared_cents` : `NULL`;
        const snapExpr = darCols.has("ledger_snapshot") ? `COALESCE(ledger_snapshot, '')` : `''`;
        db.exec(`
          DROP TRIGGER IF EXISTS director_review_no_update;
          DROP TRIGGER IF EXISTS director_review_no_delete;
          CREATE TABLE director_attempt_reviews__v33_rebuilt (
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
          INSERT INTO director_attempt_reviews__v33_rebuilt (
            id, project_id, original_project_id, episode_id, input_digest, scene_label, model_label,
            ledger_id, original_created_at, reviewed_at, charge_outcome, declared_cents, ledger_snapshot
          )
          SELECT
            id, project_id, ${origProjExpr}, episode_id, input_digest, scene_label, model_label,
            ledger_id, original_created_at, reviewed_at, ${chargeExpr}, ${declaredExpr}, ${snapExpr}
          FROM director_attempt_reviews;
          DROP TABLE director_attempt_reviews;
          ALTER TABLE director_attempt_reviews__v33_rebuilt RENAME TO director_attempt_reviews;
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
      }
      // 5. Ensure director_scene_attempts has scene_label/model_label/ledger_id (if remote 035 ran without 036)
      const dsaCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(director_scene_attempts)`).map((c) => c.name),
      );
      if (dsaCols.size > 0) {
        if (!dsaCols.has("scene_label")) db.exec(`ALTER TABLE director_scene_attempts ADD COLUMN scene_label TEXT NOT NULL DEFAULT ''`);
        if (!dsaCols.has("model_label")) db.exec(`ALTER TABLE director_scene_attempts ADD COLUMN model_label TEXT NOT NULL DEFAULT ''`);
        if (!dsaCols.has("ledger_id")) db.exec(`ALTER TABLE director_scene_attempts ADD COLUMN ledger_id TEXT`);
      }
      // 6. Hot composite lookup indexes (equivalent to remote v3.2.10_042_hot_lookup_indexes)
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_shots_episode_order ON shots (episode_id, order_index);
        CREATE INDEX IF NOT EXISTS idx_takes_shot_kind_selected ON takes (shot_id, kind, is_selected);
        CREATE INDEX IF NOT EXISTS idx_takes_media_sha256 ON takes (media_sha256);
      `);
    },
  },
  {
    version: "v3.3.0_032_write_compatible_motion_reviews",
    description: "Retire the required legacy motion column and translate remote motion review classifications",
    apply: reconcileRemoteMotionReviews,
  },
  {
    version: "v3.3.0_033_import_remote_take_visual_snapshots",
    description: "Preserve remote 028 per-take visual snapshots without inventing v3.3 provenance digests",
    apply: (db) => {
      const columns = db.all<{ name: string }>("PRAGMA table_info(takes)");
      if (!columns.some((column) => column.name === "visual_spec_snapshot_json")) return;
      // The remote snapshot predates frozen layers. Keep the exact bytes and
      // mark the comparable digest unknown, never infer it from today's spec.
      db.exec(`
        INSERT INTO take_visual_spec_provenance (
          take_id, project_id, shot_id, effective_spec_digest, snapshot_json, resolved_at
        )
        SELECT t.id, e.project_id, t.shot_id, '', t.visual_spec_snapshot_json, t.created_at
        FROM takes t
        JOIN shots s ON s.id = t.shot_id
        JOIN episodes e ON e.id = s.episode_id
        WHERE t.visual_spec_snapshot_json IS NOT NULL AND TRIM(t.visual_spec_snapshot_json) != ''
        ON CONFLICT(take_id) DO NOTHING;
      `);
    },
  },
  {
    version: "v3.3.0_034_first_frame_critical_review",
    description: "Store author confirmation bound to exact first-frame bytes and critical conditions",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS first_frame_critical_reviews (
      shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
      input_digest TEXT NOT NULL, conditions_json TEXT NOT NULL, confirmed_at TEXT NOT NULL
    )`),
  },
  {
    version: "v3.2.11_043_shot_lock_cadence_text_guard",
    description: "Add per-shot lock, stylized stop-motion frame cadence, and visible text constraint columns on shots",
    apply: (db) => {
      const cols = new Set(db.all<{ name: string }>("PRAGMA table_info(shots)").map((c) => c.name));
      if (!cols.has("locked")) db.exec("ALTER TABLE shots ADD COLUMN locked INTEGER NOT NULL DEFAULT 0");
      if (!cols.has("frame_cadence")) db.exec("ALTER TABLE shots ADD COLUMN frame_cadence TEXT");
      if (!cols.has("visible_text_constraint")) db.exec("ALTER TABLE shots ADD COLUMN visible_text_constraint TEXT");
    },
  },
  {
    version: "v3.3.0_035_candidate_video_reviews",
    description: "Persist per-take author reviews and guard video adoption in the same SQLite transaction",
    apply: installCandidateVideoReviews,
  },
  {
    version: "v3.3.0_036_outbound_permissions",
    description: "Track project and asset restrictions separately from per-request approvals",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS outbound_permissions (
      project_id TEXT NOT NULL, revision INTEGER NOT NULL, settings TEXT NOT NULL, saved_at TEXT NOT NULL,
      PRIMARY KEY(project_id, revision)
    )`),
  },
  {
    version: "v3.3.0_037_manual_split_undo",
    description: "Keep manual timeline split undo snapshots in the owning project",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS manual_split_undo (
      seq INTEGER PRIMARY KEY, project_id TEXT NOT NULL,
      episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
      first_id TEXT NOT NULL, second_id TEXT NOT NULL,
      offset_sec REAL NOT NULL, created_ms INTEGER NOT NULL,
      digest TEXT NOT NULL, snapshot_json TEXT NOT NULL,
      UNIQUE(project_id, second_id)
    )`),
  },
  {
    version: "v3.3.0_038_creative_decisions",
    description: "Keep creative decisions independent from dispatch approval and protect locked character voices",
    apply: createCreativeJournal,
  },
  { version: "v3.3.0_039_visual_spec_pins", description: "Pin inherited visual specifications", apply: createVisualPins },
  { version: "v3.3.0_040_creative_details", description: "Store sample ranges and author responses", apply: createCreativeDetails },
  { version: "v3.3.0_041_ink_protection", description: "Bind the protected prefix to the decoded take", apply: installInkProtection },
  { version: "v3.3.0_042_local_rejection", description: "Keep reversible local candidate decisions", apply: installLocalRejectionJournal },
  { version: "v3.3.0_043_end_frames", description: "Separate end-frame candidates from first-frame takes", apply: installEndFrames },
  { version: "v3.3.0_044_credits_only", description: "Keep grant-only funding independent of budget limits", apply: addFundingPolicy },
];
