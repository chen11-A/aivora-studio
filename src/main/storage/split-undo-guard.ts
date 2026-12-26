import { createHash } from "node:crypto";
import type { ShotSplitRestoreSnapshot } from "../../shared/types/v24-ipc";
import { encodeSqlRow } from "./sql-row-snapshot";
import type { SqliteDriver, SqlParam } from "./sqlite-driver";

/** Same post-apply guard as director undo, scoped to the two halves and their dependents. */
export function splitStateDigest(
  db: SqliteDriver, projectId: string, first: string, second: string, snapshot: ShotSplitRestoreSnapshot,
): string {
  const ids = [first, second];
  const parts = db.all<Record<string, SqlParam>>(
    `SELECT s.* FROM shots s JOIN episodes e ON e.id=s.episode_id
     JOIN scenes c ON c.id=s.scene_id AND c.episode_id=e.id
     WHERE e.project_id=? AND e.id=? AND s.id IN (?,?) ORDER BY s.order_index,s.id`,
    projectId, snapshot.episodeId, ...ids,
  );
  if (parts.length !== 2 || parts[0]?.id !== first || parts[1]?.id !== second ||
      parts[0].scene_id !== parts[1].scene_id || Number(parts[1].order_index) !== Number(parts[0].order_index) + 1) {
    throw new Error("无法撤销拆镜：两段已缺失、移位或不再属于原作品、分集和场次。");
  }
  const hash = createHash("sha256");
  // Include the undo payload, but not its own checksum or timestamp-only saves.
  hash.update(JSON.stringify([projectId, { ...snapshot, postSplitDigest: undefined },
    parts.map(row => { delete row.updated_at; return encodeSqlRow(row); })]));
  hash.update(JSON.stringify(db.get(
    "SELECT bgm_cues_json,subtitle_cues_json FROM episodes WHERE id=? AND project_id=?", snapshot.episodeId, projectId,
  )));
  const tables = db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  );
  for (const { name } of tables) {
    if (name === "shots" || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) continue;
    const clauses: string[] = [];
    const params: string[] = [];
    for (const { name: col } of db.all<{ name: string }>(`PRAGMA table_info("${name}")`)) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(col)) continue;
      if (/(^|_)shot_id$/.test(col)) {
        clauses.push(`"${col}" IN (?,?)`);
      } else if (/(^|_)take_id$/.test(col)) {
        clauses.push(`"${col}" IN (SELECT id FROM takes WHERE shot_id IN (?,?))`);
      } else continue;
      params.push(...ids);
    }
    if (!clauses.length) continue;
    const rows = db.all<Record<string, SqlParam>>(
      `SELECT * FROM "${name}" WHERE ${clauses.join(" OR ")}`, ...params,
    ).map(row => JSON.stringify(encodeSqlRow(row))).sort();
    if (rows.length) hash.update(JSON.stringify([name, rows]));
  }
  return hash.digest("hex");
}
