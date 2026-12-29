import { randomUUID } from "node:crypto";
import { createVerifiedRollingBackup } from "./backup-manager";
import { hasUnknownProjectMigrations } from "./schema-compatibility";
import type { SqliteDriver } from "./sqlite-driver";

/** Check before migrations: missing owners cannot be reconstructed without guessing. */
export function assertShotOwnersExist(db: SqliteDriver): void {
  const tables = new Set(db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name));
  if (!tables.has("shots")) return;
  if (!tables.has("scenes") || !tables.has("episodes")) {
    if (db.get("SELECT id FROM shots LIMIT 1")) throw new Error("作品的场次或分集数据缺失，已停止打开；请先复制完整目录并从备份恢复。");
    return;
  }
  const orphan = db.get<{ id: string }>(`SELECT shots.id FROM shots
    LEFT JOIN scenes ON scenes.id = shots.scene_id
    LEFT JOIN episodes ON episodes.id = shots.episode_id
    WHERE scenes.id IS NULL OR episodes.id IS NULL LIMIT 1`);
  if (orphan) throw new Error(`镜头 ${orphan.id} 指向缺失的场次或分集，已停止打开；请先复制完整目录并从备份恢复，未自动改动原数据。`);
}

export function projectReadOnlyReason(db: SqliteDriver): string | null {
  if (hasUnknownProjectMigrations(db)) return "作品包含未知数据库迁移，仅可查看。请在首页找回或复制作品目录，另存后用更新版本打开。";
  assertShotOwnersExist(db);
  if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shots'") &&
      db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scenes'") &&
      db.get("SELECT 1 FROM shots s JOIN scenes c ON c.id=s.scene_id WHERE s.episode_id<>c.episode_id LIMIT 1"))
    return "镜头与场次分集不一致，仅可查看。请在首页找回或复制作品目录，仅对恢复副本确认修复。";
  return null;
}

/** Preserve the original database before moving mismatched shots into copied scenes. */
export function repairCrossEpisodeScenes(db: SqliteDriver, projectDir: string): number {
  const mismatches = db.all<{ scene_id: string; episode_id: string }>(
    `SELECT DISTINCT shots.scene_id, shots.episode_id FROM shots
     JOIN scenes ON scenes.id = shots.scene_id WHERE shots.episode_id != scenes.episode_id`,
  );
  if (mismatches.length === 0) return 0;
  createVerifiedRollingBackup(projectDir, db, { label: "cross-episode-repair" });
  const columns = db.all<{ name: string }>("PRAGMA table_info(scenes)")
    .map((col) => col.name).filter((name) => !["id", "episode_id", "order_index"].includes(name));
  const quoted = columns.map((name) => `"${name.replaceAll('"', '""')}"`).join(", ");
  db.transaction(() => {
    for (const row of mismatches) {
      const next = db.get<{ n: number }>("SELECT COALESCE(MAX(order_index), -1) + 1 AS n FROM scenes WHERE episode_id = ?", row.episode_id)?.n ?? 0;
      const sceneId = `sc_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
      db.run(`INSERT INTO scenes (id, episode_id, order_index, ${quoted}) SELECT ?, ?, ?, ${quoted} FROM scenes WHERE id = ?`,
        sceneId, row.episode_id, next, row.scene_id);
      db.run("UPDATE shots SET scene_id = ? WHERE scene_id = ? AND episode_id = ?", sceneId, row.scene_id, row.episode_id);
    }
  });
  return mismatches.length;
}
