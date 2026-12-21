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
      if (!assetCols.has("variants_json")) {
        db.exec("ALTER TABLE assets ADD COLUMN variants_json TEXT");
      }
      if (!assetCols.has("voice_profile_json")) {
        db.exec("ALTER TABLE assets ADD COLUMN voice_profile_json TEXT");
      }
      const shotCols = new Set(
        db.all<{ name: string }>("PRAGMA table_info(shots)").map((c) => c.name),
      );
      if (!shotCols.has("dialogue_turns_json")) {
        db.exec("ALTER TABLE shots ADD COLUMN dialogue_turns_json TEXT");
      }
      if (!shotCols.has("asset_variant_map_json")) {
        db.exec("ALTER TABLE shots ADD COLUMN asset_variant_map_json TEXT");
      }
      if (!shotCols.has("model_override_json")) {
        db.exec("ALTER TABLE shots ADD COLUMN model_override_json TEXT");
      }
    },
  },
];
