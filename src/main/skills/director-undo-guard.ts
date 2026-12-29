import { createHash } from "node:crypto";
import type { PersistedDirectorUndoSnapshot } from "../storage/project-maintenance";
import { encodeSqlRow } from "../storage/sql-row-snapshot";
import type { SqliteDriver, SqlParam } from "../storage/sqlite-driver";

/** State that an episode-wide restore could delete or overwrite. */
export function directorUndoStateDigest(
  db: SqliteDriver,
  episodeId: string,
  createdAssetIds: string[],
): string {
  const shots = db
    .all<{ id: string }>("SELECT id FROM shots WHERE episode_id = ? ORDER BY id", episodeId)
    .map((row) => row.id);
  const tables = db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  const snapshot: Record<string, unknown[]> = {};
  for (const { name } of tables) {
    if (
      name === "director_undo_snapshots" ||
      name === "director_undo_readonly_archives" ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
    ) {
      continue;
    }
    const columns = new Set(
      db.all<{ name: string }>(`PRAGMA table_info("${name}")`).map((column) => column.name),
    );
    const clauses: string[] = [];
    const params: SqlParam[] = [];
    if (name === "episodes") {
      clauses.push("id = ?");
      params.push(episodeId);
    }
    if (columns.has("episode_id")) {
      clauses.push("episode_id = ?");
      params.push(episodeId);
    }
    for (const column of ["shot_id", "prev_shot_id", "next_shot_id"]) {
      if (columns.has(column) && shots.length) {
        clauses.push(`"${column}" IN (${shots.map(() => "?").join(",")})`);
        params.push(...shots);
      }
    }
    if (name === "assets" && createdAssetIds.length) {
      clauses.push(`id IN (${createdAssetIds.map(() => "?").join(",")})`);
      params.push(...createdAssetIds);
    }
    if (!clauses.length) continue;
    const scoped = db
      .all<Record<string, SqlParam>>(`SELECT * FROM "${name}" WHERE ${clauses.join(" OR ")}`, ...params)
      .map(encodeSqlRow);
    if (scoped.length) {
      snapshot[name] = scoped.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    }
  }
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}

export function recordDirectorUndoPostApplyDigest(
  db: SqliteDriver,
  episodeId: string,
  undoToken: string,
): void {
  const saved = db.get<{ snapshot_json: string }>(
    "SELECT snapshot_json FROM director_undo_snapshots WHERE undo_token = ?",
    undoToken,
  );
  if (!saved) throw new Error("拆镜撤销快照缺失，已取消采纳。");
  const recorded = JSON.parse(saved.snapshot_json) as PersistedDirectorUndoSnapshot;
  recorded.postApplyDigest = directorUndoStateDigest(db, episodeId, recorded.createdAssetIds);
  db.run(
    "UPDATE director_undo_snapshots SET snapshot_json = ? WHERE undo_token = ?",
    JSON.stringify(recorded),
    undoToken,
  );
}

/** Keep created assets if any remaining record refers to them. */
export function hasRemainingAssetReference(db: SqliteDriver, assetId: string): boolean {
  for (const { name } of db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  )) {
    if (
      [
        "assets",
        "director_undo_snapshots",
        "director_undo_readonly_archives",
        "director_character_provenance",
      ].includes(name) ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
    ) {
      continue;
    }
    const columns = db
      .all<{ name: string; type: string }>(`PRAGMA table_info("${name}")`)
      .filter((column) => /TEXT|CHAR|CLOB/i.test(column.type));
    if (!columns.length) continue;
    const conditions = columns.map((column) => `instr("${column.name.replaceAll('"', '""')}", ?) > 0`);
    if (
      db.get(
        `SELECT 1 AS found FROM "${name}" WHERE ${conditions.join(" OR ")} LIMIT 1`,
        ...conditions.map(() => assetId),
      )
    ) {
      return true;
    }
  }
  return false;
}
