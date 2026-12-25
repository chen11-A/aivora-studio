import type { SqliteDriver } from "./sqlite-driver";

/** v3.3 Spatial area SQLite migrations (appended after v3.2.0_023 in V3_PRODUCTION_MIGRATIONS). */
export const V33_SPATIAL_MIGRATIONS: ReadonlyArray<{
  version: string;
  description: string;
  apply: (db: SqliteDriver) => void;
}> = [];