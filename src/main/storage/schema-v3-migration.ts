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
    version: "v3.2.10_042_hot_lookup_indexes",
    description:
      "Add idempotent hot-lookup composite indexes on shots(episode_id, order_index) and takes(shot_id, kind, is_selected / media_sha256)",
    apply: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_shots_episode_order ON shots(episode_id, order_index);
        CREATE INDEX IF NOT EXISTS idx_takes_shot_kind_selected ON takes(shot_id, kind, is_selected);
        CREATE INDEX IF NOT EXISTS idx_takes_media_sha256 ON takes(media_sha256);
      `);
    },
  },
];

