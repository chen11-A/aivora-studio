import { V2_MIGRATIONS } from "./schema-v2-migration";
import type { SqliteDriver } from "./sqlite-driver";

/** Unknown migration keys may represent a newer writer; never infer compatibility from the key's version. */
export function hasUnknownProjectMigrations(db: SqliteDriver): boolean {
  if (!db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")) return false;
  const known = new Set(V2_MIGRATIONS.map((migration) => migration.version));
  return db.all<{ version: string }>("SELECT version FROM schema_migrations").some((row) => !known.has(row.version));
}

export function assertKnownProjectMigrations(db: SqliteDriver): void {
  if (hasUnknownProjectMigrations(db)) throw new Error("作品包含未知数据库迁移，已停止写入；请用较新版本打开或先复制完整目录。");
}
