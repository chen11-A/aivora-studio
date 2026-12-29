import { existsSync } from "node:fs";
import path from "node:path";
import type { BackupEntry } from "./backup-manager";
import { completePreMigrationBackup, getOrCreateMigrationBaseline } from "./migration-baseline";
import { V29_LATE_AND_SPATIAL_MIGRATIONS } from "./schema-v29-spatial-migration";
import { V3_PRODUCTION_MIGRATIONS } from "./schema-v3-migration";
import type { SqliteDriver } from "./sqlite-driver";

export const V2_MIGRATIONS: ReadonlyArray<{
  version: string;
  description: string;
  apply: (db: SqliteDriver) => void;
}> = [
  {
    version: "v2.0.0_001_production_contracts_and_continuity",
    description:
      "Add 3-tier production sheets, scene continuity states, stage coordinator states, 7-group shot_spec_json, and honest draft approval defaults",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS production_sheets (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          scope_type TEXT NOT NULL,
          scope_id TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          content_json TEXT NOT NULL DEFAULT '{}',
          approval_status TEXT NOT NULL DEFAULT 'draft',
          content_sha256 TEXT NOT NULL DEFAULT '',
          dependency_sha256 TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL,
          UNIQUE(project_id, scope_type, scope_id)
        );

        CREATE TABLE IF NOT EXISTS scene_continuity_states (
          scene_id TEXT PRIMARY KEY REFERENCES scenes(id) ON DELETE CASCADE,
          episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
          location_asset_id TEXT,
          transition_type TEXT NOT NULL DEFAULT 'scene_reset',
          lighting_state TEXT NOT NULL DEFAULT '',
          weather_state TEXT NOT NULL DEFAULT '',
          time_of_day TEXT NOT NULL DEFAULT '',
          screen_layout_json TEXT NOT NULL DEFAULT '[]',
          body_positions_json TEXT NOT NULL DEFAULT '[]',
          props_state_json TEXT NOT NULL DEFAULT '{}',
          wardrobe_state_json TEXT NOT NULL DEFAULT '{}',
          version INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS stage_coordinator_states (
          episode_id TEXT PRIMARY KEY REFERENCES episodes(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          current_stage TEXT NOT NULL DEFAULT 'script_ready',
          animatic_approved INTEGER NOT NULL DEFAULT 0,
          art_locked INTEGER NOT NULL DEFAULT 0,
          lipsync_mode TEXT NOT NULL DEFAULT 'on_screen_only',
          gate_snapshot_json TEXT NOT NULL DEFAULT '{}',
          updated_at TEXT NOT NULL
        );
      `);

      const epCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(episodes)`).map((c) => c.name),
      );
      if (!epCols.has("shootable_script_json")) {
        db.exec(`ALTER TABLE episodes ADD COLUMN shootable_script_json TEXT`);
      }
      if (!epCols.has("pacing_preset")) {
        db.exec(`ALTER TABLE episodes ADD COLUMN pacing_preset TEXT NOT NULL DEFAULT 'cinematic'`);
      }

      const shotCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(shots)`).map((c) => c.name),
      );
      if (!shotCols.has("shot_spec_json")) {
        db.exec(`ALTER TABLE shots ADD COLUMN shot_spec_json TEXT`);
      }
      if (!shotCols.has("approval_status")) {
        // Legacy records MUST default to 'draft' — never fake creative approval on migrated rows!
        db.exec(`ALTER TABLE shots ADD COLUMN approval_status TEXT NOT NULL DEFAULT 'draft'`);
      }
    },
  },
  {
    version: "v2.0.0_002_budget_ledger_and_multi_ep_queue",
    description:
      "Add F16 atomic budget policies/ledger tables and persistent multi-episode export queue table",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS budget_policies (
          project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
          max_budget_cents INTEGER NOT NULL DEFAULT 0,
          currency TEXT NOT NULL DEFAULT 'USD',
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS budget_ledger (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          job_id TEXT,
          shot_id TEXT,
          kind TEXT NOT NULL,
          status TEXT NOT NULL,
          quoted_cents INTEGER NOT NULL DEFAULT 0,
          reserved_cents INTEGER NOT NULL DEFAULT 0,
          settled_cents INTEGER,
          approval_id TEXT NOT NULL,
          dispatch_id TEXT NOT NULL UNIQUE,
          input_sha256 TEXT NOT NULL,
          remote_task_id TEXT,
          dispatched_to_network INTEGER NOT NULL DEFAULT 0,
          provider_label TEXT NOT NULL DEFAULT '',
          model_id TEXT NOT NULL DEFAULT '',
          note TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS multi_episode_export_queues (
          queue_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'idle',
          episode_order_json TEXT NOT NULL DEFAULT '[]',
          items_json TEXT NOT NULL DEFAULT '[]',
          output_dir TEXT NOT NULL DEFAULT '',
          merge_all INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: "v2.0.0_003_export_delivery_journal",
    description: "Crash-safe formal export delivery journal binding published MP4 SHA-256, snapshotDigest, and pre-publish QC reports",
    apply: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS export_delivery_records (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          episode_id TEXT NOT NULL,
          export_mode TEXT NOT NULL,
          status TEXT NOT NULL,
          output_path TEXT NOT NULL,
          output_sha256 TEXT NOT NULL,
          snapshot_digest TEXT NOT NULL,
          content_qc_json TEXT,
          tech_qc_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_delivery_records_proj_ep
          ON export_delivery_records(project_id, episode_id, status);
      `);
    },
  },
  {
    version: "v2.0.0_004_video_continuity_and_seams",
    description:
      "Add shot-level first/last frame, reference video, multimodal video generation mode, native audio toggle, and seam transition / J-L cut fields",
    apply: (db) => {
      const shotCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(shots)`).map((c) => c.name),
      );
      if (!shotCols.has("end_frame_media_path")) {
        db.exec(`ALTER TABLE shots ADD COLUMN end_frame_media_path TEXT`);
      }
      if (!shotCols.has("reference_video_path")) {
        db.exec(`ALTER TABLE shots ADD COLUMN reference_video_path TEXT`);
      }
      if (!shotCols.has("video_gen_mode")) {
        db.exec(`ALTER TABLE shots ADD COLUMN video_gen_mode TEXT NOT NULL DEFAULT 'first_frame'`);
      }
      if (!shotCols.has("native_audio_enabled")) {
        db.exec(`ALTER TABLE shots ADD COLUMN native_audio_enabled INTEGER NOT NULL DEFAULT 1`);
      }
      if (!shotCols.has("seam_transition_type")) {
        db.exec(`ALTER TABLE shots ADD COLUMN seam_transition_type TEXT NOT NULL DEFAULT 'cut'`);
      }
      if (!shotCols.has("seam_transition_sec")) {
        db.exec(`ALTER TABLE shots ADD COLUMN seam_transition_sec REAL NOT NULL DEFAULT 0.4`);
      }
      if (!shotCols.has("audio_jcut_sec")) {
        db.exec(`ALTER TABLE shots ADD COLUMN audio_jcut_sec REAL NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    version: "v2.1.0_005_segmented_bgm_and_seam_sfx",
    description:
      "Add per-episode segmented BGM cues (bgm_cues_json) and per-shot seam SFX type/volume columns",
    apply: (db) => {
      const epCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(episodes)`).map((c) => c.name),
      );
      if (!epCols.has("bgm_cues_json")) {
        db.exec(`ALTER TABLE episodes ADD COLUMN bgm_cues_json TEXT NOT NULL DEFAULT '[]'`);
      }
      const shotCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(shots)`).map((c) => c.name),
      );
      if (!shotCols.has("seam_sfx_type")) {
        db.exec(`ALTER TABLE shots ADD COLUMN seam_sfx_type TEXT NOT NULL DEFAULT 'none'`);
      }
      if (!shotCols.has("seam_sfx_volume_db")) {
        db.exec(`ALTER TABLE shots ADD COLUMN seam_sfx_volume_db REAL NOT NULL DEFAULT -10`);
      }
    },
  },
  {
    version: "v2.1.2_006_shot_performance_sheet",
    description:
      "Add nullable per-shot performance_sheet_json column on shots for single-shot performance sheets & Flow export",
    apply: (db) => {
      const shotCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(shots)`).map((c) => c.name),
      );
      if (!shotCols.has("performance_sheet_json")) {
        db.exec(`ALTER TABLE shots ADD COLUMN performance_sheet_json TEXT`);
      }
    },
  },
  {
    version: "v2.3.0_007_soundscape_and_2d_overlays",
    description:
      "Add per-episode ambience preset/volume and per-shot action_sfx_json & overlay_card_json columns",
    apply: (db) => {
      const epCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(episodes)`).map((c) => c.name),
      );
      if (!epCols.has("ambience_preset")) {
        db.exec(`ALTER TABLE episodes ADD COLUMN ambience_preset TEXT NOT NULL DEFAULT 'none'`);
      }
      if (!epCols.has("ambience_volume_db")) {
        db.exec(`ALTER TABLE episodes ADD COLUMN ambience_volume_db REAL NOT NULL DEFAULT -26`);
      }
      const shotCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(shots)`).map((c) => c.name),
      );
      if (!shotCols.has("action_sfx_json")) {
        db.exec(`ALTER TABLE shots ADD COLUMN action_sfx_json TEXT NOT NULL DEFAULT '[]'`);
      }
      if (!shotCols.has("overlay_card_json")) {
        db.exec(`ALTER TABLE shots ADD COLUMN overlay_card_json TEXT`);
      }
    },
  },
  {
    version: "v2.4.0_008_cinematics_and_reframe",
    description:
      "Add per-episode color_grade_preset and per-shot playback_rate, freeze_tail_sec, impact_fx, color_grade_preset, and reframe_json columns",
    apply: (db) => {
      const epCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(episodes)`).map((c) => c.name),
      );
      if (!epCols.has("color_grade_preset")) {
        db.exec(`ALTER TABLE episodes ADD COLUMN color_grade_preset TEXT NOT NULL DEFAULT 'none'`);
      }
      const shotCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(shots)`).map((c) => c.name),
      );
      if (!shotCols.has("playback_rate")) {
        db.exec(`ALTER TABLE shots ADD COLUMN playback_rate REAL NOT NULL DEFAULT 1`);
      }
      if (!shotCols.has("freeze_tail_sec")) {
        db.exec(`ALTER TABLE shots ADD COLUMN freeze_tail_sec REAL NOT NULL DEFAULT 0`);
      }
      if (!shotCols.has("impact_fx")) {
        db.exec(`ALTER TABLE shots ADD COLUMN impact_fx TEXT NOT NULL DEFAULT 'none'`);
      }
      if (!shotCols.has("color_grade_preset")) {
        db.exec(`ALTER TABLE shots ADD COLUMN color_grade_preset TEXT NOT NULL DEFAULT 'inherit'`);
      }
      if (!shotCols.has("reframe_json")) {
        db.exec(`ALTER TABLE shots ADD COLUMN reframe_json TEXT`);
      }
    },
  },
  {
    version: "v2.4.0_009_split_speech_window",
    description:
      "Add per-shot speech_offset_sec and speech_trim_end_sec columns for lossless split speech continuity",
    apply: (db) => {
      const shotCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(shots)`).map((c) => c.name),
      );
      if (!shotCols.has("speech_offset_sec")) {
        db.exec(`ALTER TABLE shots ADD COLUMN speech_offset_sec REAL NOT NULL DEFAULT 0`);
      }
      if (!shotCols.has("speech_trim_end_sec")) {
        db.exec(`ALTER TABLE shots ADD COLUMN speech_trim_end_sec REAL`);
      }
    },
  },
  {
    version: "v2.4.1_010_split_subtitle_alignment",
    description:
      "Add dialogue_cues_json and subtitle_alignment_status columns so timestamped splits stay exact and estimated splits are never treated as aligned",
    apply: (db) => {
      const shotCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(shots)`).map((c) => c.name),
      );
      if (!shotCols.has("dialogue_cues_json")) {
        db.exec(`ALTER TABLE shots ADD COLUMN dialogue_cues_json TEXT`);
      }
      if (!shotCols.has("subtitle_alignment_status")) {
        db.exec(
          `ALTER TABLE shots ADD COLUMN subtitle_alignment_status TEXT NOT NULL DEFAULT 'aligned'`,
        );
      }
    },
  },
  {
    version: "v2.5.1_011_episode_subtitle_cues",
    description:
      "Add subtitle_cues_json column on episodes so imported episode SRT cues retain exact cross-shot timestamps without truncating at shot cuts",
    apply: (db) => {
      const epCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(episodes)`).map((c) => c.name),
      );
      if (!epCols.has("subtitle_cues_json")) {
        db.exec(`ALTER TABLE episodes ADD COLUMN subtitle_cues_json TEXT`);
      }
    },
  },
  {
    version: "v2.7.0_012_scene_lighting_notes",
    description:
      "Add lighting_notes column on assets so scene-level lighting, color temperature, and optical focus discipline inherit across all shots in the same scene",
    apply: (db) => {
      const assetCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(assets)`).map((c) => c.name),
      );
      if (!assetCols.has("lighting_notes")) {
        db.exec(`ALTER TABLE assets ADD COLUMN lighting_notes TEXT NOT NULL DEFAULT ''`);
      }
    },
  },
  {
    version: "v2.7.1_013_scene_location_zones",
    description:
      "Add nullable location_zone_id, location_zone_label, and scene_ref_asset_ids_json columns on scenes so sub-zones (e.g. rain_shelter vs open_dock) stay cleanly separated without breaking legacy projects",
    apply: (db) => {
      const sceneCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(scenes)`).map((c) => c.name),
      );
      if (!sceneCols.has("location_zone_id")) {
        db.exec(`ALTER TABLE scenes ADD COLUMN location_zone_id TEXT`);
      }
      if (!sceneCols.has("location_zone_label")) {
        db.exec(`ALTER TABLE scenes ADD COLUMN location_zone_label TEXT`);
      }
      if (!sceneCols.has("scene_ref_asset_ids_json")) {
        db.exec(`ALTER TABLE scenes ADD COLUMN scene_ref_asset_ids_json TEXT`);
      }
    },
  },
  {
    version: "v2.8.2_014_shot_preserved_native_audio",
    description:
      "Add nullable preserved_native_audio_json column on shots so preserved native/ambient video audio lives independently from standalone speech takes",
    apply: (db) => {
      const shotCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(shots)`).map((c) => c.name),
      );
      if (!shotCols.has("preserved_native_audio_json")) {
        db.exec(`ALTER TABLE shots ADD COLUMN preserved_native_audio_json TEXT`);
      }
    },
  },
  {
    version: "v2.8.5_015_episode_applied_script_digest",
    description:
      "Add nullable applied_script_digest column on episodes so whole-paragraph script edits immediately mark old shots stale",
    apply: (db) => {
      const epCols = new Set(
        db.all<{ name: string }>(`PRAGMA table_info(episodes)`).map((c) => c.name),
      );
      if (!epCols.has("applied_script_digest")) {
        db.exec(`ALTER TABLE episodes ADD COLUMN applied_script_digest TEXT`);
      }
    },
  },
  ...V29_LATE_AND_SPATIAL_MIGRATIONS,
  {
    version: "v2.9.0_016_episode_subtitle_cut",
    description: "Remember the cut used for an imported episode SRT",
    apply: (db) => {
      if (!db.all<{ name: string }>(`PRAGMA table_info(episodes)`).some((c) => c.name === "subtitle_cut_digest")) {
        db.exec(`ALTER TABLE episodes ADD COLUMN subtitle_cut_digest TEXT`);
      }
    },
  },
  ...V3_PRODUCTION_MIGRATIONS,
];

export type MigrationRunReport = {
  appliedVersions: string[];
  backupCreated: BackupEntry | null;
};

export function hasPendingV2Migrations(
  db: SqliteDriver,
  migrations: ReadonlyArray<{ version: string }> = V2_MIGRATIONS,
): boolean {
  const hasTable = Boolean(
    db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`,
    ),
  );
  if (!hasTable) return migrations.length > 0;
  const applied = new Set(
    db.all<{ version: string }>(`SELECT version FROM schema_migrations`).map((r) => r.version),
  );
  return migrations.some((m) => !applied.has(m.version));
}

export function ensurePreMigrationBackupIfNeeded(
  db: SqliteDriver,
  projectDir?: string,
  migrations: ReadonlyArray<{ version: string }> = V2_MIGRATIONS,
): BackupEntry | null {
  if (!projectDir || !existsSync(path.join(projectDir, "project.db"))) return null;
  const hasProjectsTable = Boolean(
    db.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projects'`,
    ),
  );
  if (!hasProjectsTable) return null;
  const hasExistingData = Boolean(
    db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM projects`)?.c,
  );
  if (!hasExistingData) return null;
  if (!existsSync(path.join(projectDir, ".backups", ".pending-migration-baseline")) && !hasPendingV2Migrations(db, migrations)) return null;
  return getOrCreateMigrationBaseline(projectDir, db);
}

/**
 * Backup-first incremental v2 migration runner:
 * 1. Creates a verified `VACUUM INTO` + `PRAGMA integrity_check` rolling backup BEFORE running any DDL
 *    (when `projectDir` holds an existing populated `project.db` and `backupAlreadyCreated` is false).
 * 2. Ensures `schema_migrations` tracking table exists.
 * 3. Runs each pending migration inside a single IMMEDIATE transaction so any failure rolls back cleanly
 *    without corrupting existing tables or deleting the pre-migration backup.
 */
export function runV2SchemaMigrations(
  db: SqliteDriver,
  options?: {
    projectDir?: string;
    backupAlreadyCreated?: boolean;
    migrations?: ReadonlyArray<{ version: string; description: string; apply: (db: SqliteDriver) => void }>;
  },
): MigrationRunReport {
  const migrations = options?.migrations ?? V2_MIGRATIONS;
  const backupCreated = options?.backupAlreadyCreated
    ? null
    : ensurePreMigrationBackupIfNeeded(db, options?.projectDir, migrations);

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      description TEXT NOT NULL DEFAULT '',
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set(
    db.all<{ version: string }>(`SELECT version FROM schema_migrations`).map((r) => r.version),
  );
  const pending = migrations.filter((m) => !applied.has(m.version));
  if (pending.length === 0) {
    if (!options?.backupAlreadyCreated) completePreMigrationBackup(options?.projectDir);
    return { appliedVersions: [], backupCreated };
  }

  const appliedVersions: string[] = [];
  for (const mig of pending) {
    const now = new Date().toISOString();
    db.transaction(() => {
      mig.apply(db);
      db.run(
        `INSERT INTO schema_migrations (version, description, applied_at) VALUES (?, ?, ?)`,
        mig.version,
        mig.description,
        now,
      );
    });
    appliedVersions.push(mig.version);
  }

  if (!options?.backupAlreadyCreated) completePreMigrationBackup(options?.projectDir);
  return { appliedVersions, backupCreated };
}
