import { backfillDecoupledShotSeamColumns } from "./shot-seam-storage";
import type { SqliteDriver } from "./sqlite-driver";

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
    version: "v3.1.1_021_dialogue_adaptation_approvals",
    description: "Persist author approvals scoped to the exact source and shot dialogue",
    apply: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS dialogue_adaptation_approvals (
        shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
        proposal_id TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        approved_at TEXT NOT NULL
      )`);
    },
  },
  {
    version: "v3.1.2_022_speech_turn_jobs",
    description: "Persist paid speech turns and their recoverable results",
    apply: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS speech_turn_jobs (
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
      )`);
    },
  },
  {
    version: "v3.1.1_023_director_proposal_baselines",
    description: "Persist the trusted proposal and its project snapshot for field conflict review",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS director_proposal_baselines (
      proposal_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, episode_id TEXT NOT NULL,
      proposal_digest TEXT NOT NULL, snapshot_json TEXT NOT NULL, created_at TEXT NOT NULL
    )`),
  },
  {
    version: "v3.1.4_025_visual_spec_versions",
    description: "Versioned visual specification for project, scene and shot scopes",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS visual_spec_versions (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      scope_type TEXT NOT NULL CHECK(scope_type IN ('project', 'scene', 'shot')),
      scope_id TEXT NOT NULL, revision INTEGER NOT NULL, content_json TEXT NOT NULL, content_sha256 TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
      PRIMARY KEY(project_id, scope_type, scope_id, revision)
    )`),
  },
  {
    version: "v3.1.5_026_first_frame_critical_review",
    description: "Store author confirmation bound to exact first-frame bytes and critical conditions",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS first_frame_critical_reviews (
      shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
      input_digest TEXT NOT NULL, conditions_json TEXT NOT NULL, confirmed_at TEXT NOT NULL
    )`),
  },
  {
    version: "v3.1.5_027_project_export_options",
    description: "Persist project-level episode and batch export options",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS project_export_options (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, options_json TEXT NOT NULL, content_sha256 TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
  },
  {
    version: "v3.1.6_028_take_visual_spec_provenance",
    description: "Persist visual specification snapshot for generated takes",
    apply: (db) => {
      const columns = new Set(db.all<{ name: string }>("PRAGMA table_info(takes)").map((column) => column.name));
      if (!columns.has("visual_spec_snapshot_json")) db.exec("ALTER TABLE takes ADD COLUMN visual_spec_snapshot_json TEXT");
      const archived = new Set(db.all<{ name: string }>("PRAGMA table_info(archived_takes)").map((column) => column.name));
      if (!archived.has("visual_spec_snapshot_json")) db.exec("ALTER TABLE archived_takes ADD COLUMN visual_spec_snapshot_json TEXT");
    },
  },
  {
    version: "v3.1.7_029_shot_feedback",
    description: "Persist creator feedback with shot version and timing context",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS shot_feedback (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      shot_id TEXT NOT NULL, episode_id TEXT NOT NULL, record_json TEXT NOT NULL, created_at TEXT NOT NULL
    )`),
  },
  {
    version: "v3.1.8_030_seam_adoption_undo",
    description: "Persist guarded before/after snapshots for seam candidate adoption",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS seam_adoption_undo (
      candidate_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, episode_id TEXT NOT NULL,
      before_json TEXT NOT NULL, after_digest TEXT NOT NULL, created_at TEXT NOT NULL
    )`),
  },
  {
    version: "v3.1.9_031_shot_feedback_ai_turns",
    description: "Persist explicitly requested shot feedback AI turns and acceptance",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS shot_feedback_ai_turns (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      shot_id TEXT NOT NULL, parent_id TEXT, feedback_id TEXT, record_json TEXT NOT NULL,
      accepted_at TEXT, created_at TEXT NOT NULL
    )`),
  },
  {
    version: "v3.2.0_032_story_fact_events",
    description: "Persist author-sourced branch and story-order fact events",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS story_fact_events (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      branch TEXT NOT NULL, story_order INTEGER NOT NULL, event_json TEXT NOT NULL,
      source_digest TEXT NOT NULL, created_at TEXT NOT NULL, superseded_by TEXT
    ); CREATE UNIQUE INDEX IF NOT EXISTS story_fact_active_order ON story_fact_events(project_id, branch, story_order) WHERE superseded_by IS NULL`),
  },
  {
    version: "v3.2.1_033_shot_feedback_ai_attempts",
    description: "Track feedback requests before dispatch and keep ambiguous outcomes for review",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS shot_feedback_ai_attempts (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      shot_id TEXT NOT NULL, input_hash TEXT NOT NULL, request_json TEXT NOT NULL, status TEXT NOT NULL,
      turn_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
  },
  {
    version: "v3.2.2_034_story_fact_shot_bindings",
    description: "Bind an author-selected story branch and point in time to a shot",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS story_fact_shot_bindings (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
      branch TEXT NOT NULL, before_order INTEGER NOT NULL, snapshot_digest TEXT NOT NULL, updated_at TEXT NOT NULL
    )`),
  },
  {
    version: "v3.2.3_035_director_scene_cache",
    description: "Persist successful director scene results for safe retries",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS director_scene_cache (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      episode_id TEXT NOT NULL, input_digest TEXT NOT NULL, content_json TEXT NOT NULL,
      content_digest TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(project_id, episode_id, input_digest)
    ); CREATE TABLE IF NOT EXISTS director_scene_attempts (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      episode_id TEXT NOT NULL, input_digest TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(project_id, episode_id, input_digest)
    )`),
  },
  {
    version: "v3.2.4_036_director_attempt_review",
    description: "Expose interrupted director requests and preserve explicit user review",
    apply: (db) => {
      const columns = new Set(db.all<{ name: string }>("PRAGMA table_info(director_scene_attempts)").map((row) => row.name));
      if (!columns.has("scene_label")) db.exec("ALTER TABLE director_scene_attempts ADD COLUMN scene_label TEXT NOT NULL DEFAULT ''");
      if (!columns.has("model_label")) db.exec("ALTER TABLE director_scene_attempts ADD COLUMN model_label TEXT NOT NULL DEFAULT ''");
      if (!columns.has("ledger_id")) db.exec("ALTER TABLE director_scene_attempts ADD COLUMN ledger_id TEXT");
      db.exec(`CREATE TABLE IF NOT EXISTS director_attempt_reviews (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        episode_id TEXT NOT NULL, input_digest TEXT NOT NULL, scene_label TEXT NOT NULL,
        model_label TEXT NOT NULL, ledger_id TEXT, original_created_at TEXT NOT NULL, reviewed_at TEXT NOT NULL
      )`);
    },
  },
  {
    version: "v3.2.5_037_budget_manual_reviews",
    description: "Keep immutable evidence for user-declared text ledger reviews",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS budget_manual_reviews (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, ledger_id TEXT NOT NULL UNIQUE,
      ledger_snapshot_json TEXT NOT NULL, snapshot_sha256 TEXT NOT NULL,
      declared_cents INTEGER NOT NULL, evidence_note TEXT NOT NULL, reviewed_at TEXT NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS budget_manual_reviews_no_update BEFORE UPDATE ON budget_manual_reviews BEGIN SELECT RAISE(ABORT, 'budget review is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS budget_manual_reviews_no_delete BEFORE DELETE ON budget_manual_reviews BEGIN SELECT RAISE(ABORT, 'budget review is immutable'); END`),
  },
  {
    version: "v3.2.6_038_director_review_outcome",
    description: "Record independently confirmed director retry decisions",
    apply: (db) => {
      const columns = new Set(db.all<{ name: string }>("PRAGMA table_info(director_attempt_reviews)").map((row) => row.name));
      if (!columns.has("charge_outcome")) db.exec("ALTER TABLE director_attempt_reviews ADD COLUMN charge_outcome TEXT NOT NULL DEFAULT 'no_charge'");
      if (!columns.has("declared_cents")) db.exec("ALTER TABLE director_attempt_reviews ADD COLUMN declared_cents INTEGER");
      if (!columns.has("ledger_snapshot")) db.exec("ALTER TABLE director_attempt_reviews ADD COLUMN ledger_snapshot TEXT NOT NULL DEFAULT ''");
      if (!columns.has("original_project_id")) db.exec("ALTER TABLE director_attempt_reviews ADD COLUMN original_project_id TEXT NOT NULL DEFAULT ''");
      db.exec("UPDATE director_attempt_reviews SET original_project_id = project_id WHERE original_project_id = ''");
      db.exec(`CREATE TRIGGER IF NOT EXISTS director_review_no_update BEFORE UPDATE OF episode_id, input_digest, scene_label, model_label, ledger_id, original_created_at, reviewed_at, charge_outcome, declared_cents, ledger_snapshot, original_project_id ON director_attempt_reviews BEGIN SELECT RAISE(ABORT, 'director review is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS director_review_no_delete BEFORE DELETE ON director_attempt_reviews BEGIN SELECT RAISE(ABORT, 'director review is immutable'); END`);
    },
  },
  {
    version: "v3.2.7_039_mcp_change_reviews",
    description: "Keep user-reviewed MCP proposals and immutable change history",
    apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS mcp_change_reviews (
      id TEXT PRIMARY KEY, origin_project_id TEXT NOT NULL, session_id TEXT NOT NULL,
      kind TEXT NOT NULL, object_id TEXT NOT NULL, input_json TEXT NOT NULL,
      preview_json TEXT NOT NULL, basis_sha256 TEXT NOT NULL, status TEXT NOT NULL,
      before_json TEXT, after_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ); CREATE TABLE IF NOT EXISTS mcp_change_audit (
      id TEXT PRIMARY KEY, origin_project_id TEXT NOT NULL, change_id TEXT NOT NULL,
      action TEXT NOT NULL, details_json TEXT NOT NULL, created_at TEXT NOT NULL
    ); CREATE TRIGGER IF NOT EXISTS mcp_audit_no_update BEFORE UPDATE ON mcp_change_audit BEGIN SELECT RAISE(ABORT, 'MCP audit is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS mcp_audit_no_delete BEFORE DELETE ON mcp_change_audit BEGIN SELECT RAISE(ABORT, 'MCP audit is immutable'); END`),
  },
  {
    version: "v3.2.8_040_episode_content_mode",
    description: "Preserve the author's explicit story starting point",
    apply: (db) => {
      const columns = db.all<{ name: string }>("PRAGMA table_info(episodes)");
      if (!columns.some((c) => c.name === "content_mode"))
        db.exec("ALTER TABLE episodes ADD COLUMN content_mode TEXT NOT NULL DEFAULT 'legacy'");
    },
  },
  { version: "v3.2.9_041_motion_reviews", description: "Bind explicit motion overlay review to source and transform", apply: (db) => db.exec(`CREATE TABLE IF NOT EXISTS shot_motion_reviews (
    shot_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, take_id TEXT NOT NULL, media_sha256 TEXT NOT NULL,
    basis TEXT NOT NULL, source_motion TEXT NOT NULL, primary_executor TEXT NOT NULL, overlay_approved INTEGER NOT NULL, reviewed_at TEXT NOT NULL
  )`) },
  {
    version: "v3.2.10_042_hot_lookup_indexes",
    description: "Add composite hot-lookup indexes on shots(episode_id, order_index), takes(shot_id, kind, is_selected), and takes(media_sha256)",
    apply: (db) => db.exec(`
      CREATE INDEX IF NOT EXISTS idx_shots_episode_order ON shots (episode_id, order_index);
      CREATE INDEX IF NOT EXISTS idx_takes_shot_kind_selected ON takes (shot_id, kind, is_selected);
      CREATE INDEX IF NOT EXISTS idx_takes_media_sha256 ON takes (media_sha256);
    `),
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
];

