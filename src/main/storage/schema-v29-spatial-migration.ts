import type { SqliteDriver } from "./sqlite-driver";

export const V29_LATE_AND_SPATIAL_MIGRATIONS: ReadonlyArray<{
  version: string;
  description: string;
  apply: (db: SqliteDriver) => void;
}> = [
  {
    version: "v2.8.8_016_episode_adaptation_source",
    description: "Keep the source used for an accepted adaptation separate from the editable screenplay",
    apply: (db) => {
      const columns = db.all<{ name: string }>("PRAGMA table_info(episodes)");
      if (!columns.some((c) => c.name === "adaptation_source_text")) {
        // Existing scripts may already be adaptations. Do not infer or backfill an original.
        db.exec("ALTER TABLE episodes ADD COLUMN adaptation_source_text TEXT");
      }
    },
  },
  {
    version: "v2.8.8_017_shot_speech_style",
    description: "Keep optional vocal direction separate from dialogue and subtitles",
    apply: (db) => {
      const columns = db.all<{ name: string }>("PRAGMA table_info(shots)");
      if (!columns.some((c) => c.name === "speech_style")) {
        db.exec("ALTER TABLE shots ADD COLUMN speech_style TEXT NOT NULL DEFAULT ''");
      }
    },
  },
  {
    version: "v2.9.0_018_spatial_3d_stage_and_world",
    description:
      "Add nullable spatial_world_json on assets (Route 2 3DGS/GLB/2.5D scene world + camera bookmarks) and spatial_blocking_json on shots (Route 1 3D actor blocking & camera motion previz)",
    apply: (db) => {
      const assetCols = new Set(
        db.all<{ name: string }>("PRAGMA table_info(assets)").map((c) => c.name),
      );
      if (!assetCols.has("spatial_world_json")) {
        db.exec("ALTER TABLE assets ADD COLUMN spatial_world_json TEXT");
      }
      const shotCols = new Set(
        db.all<{ name: string }>("PRAGMA table_info(shots)").map((c) => c.name),
      );
      if (!shotCols.has("spatial_blocking_json")) {
        db.exec("ALTER TABLE shots ADD COLUMN spatial_blocking_json TEXT");
      }
    },
  },
];
