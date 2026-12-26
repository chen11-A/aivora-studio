import type { SqliteDriver, SqlParam } from './sqlite-driver';
import { decodeSqlSnapshotValue, encodeSqlRow, type SqlSnapshotRow } from './sql-row-snapshot';

const excluded = new Set(['takes', 'dialogue_adaptation_approvals', 'first_frame_critical_reviews']);
const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;
export type ShotLinkedRows = { table: string; rows: SqlSnapshotRow[] }[];
function linkedTables(db: SqliteDriver): { table: string; column: string }[] {
  return db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .filter(({ name }) => identifier.test(name) && !excluded.has(name))
    .flatMap(({ name }) => db.all<{ table: string; from: string; to: string; on_delete: string }>(`PRAGMA foreign_key_list("${name}")`)
      .filter(fk => fk.table === 'shots' && fk.to === 'id' && fk.on_delete.toUpperCase() === 'CASCADE' && identifier.test(fk.from))
      .map(fk => ({ table: name, column: fk.from })));
}
function restoreTables(db: SqliteDriver) {
  const tables = linkedTables(db);
  for (const table of ["take_visual_spec_provenance", "director_split_dialogue_approvals"]) {
    if (!tables.some(t => t.table === table) && db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table))
      tables.push({ table, column: "shot_id" });
  }
  return tables;
}
export function snapshotShotLinkedRows(db: SqliteDriver, episodeId: string): ShotLinkedRows {
  return restoreTables(db).map(({ table, column }) => ({ table, rows: db.all<Record<string, SqlParam>>(`SELECT * FROM "${table}" WHERE "${column}" IN (SELECT id FROM shots WHERE episode_id = ?)`, episodeId).map(encodeSqlRow) })).filter(item => item.rows.length);
}
export class ShotLinkedDeletionError extends Error {}
export function assertNoShotLinkedRows(db: SqliteDriver, shotId: string): void {
  for (const { table, column } of linkedTables(db)) if (db.get(`SELECT 1 FROM "${table}" WHERE "${column}" = ? LIMIT 1`, shotId)) {
    throw new ShotLinkedDeletionError(`镜头仍有关联记录（${table}），无法安全删除；请保留该镜头后重新提交提案。`);
  }
}
export function restoreShotLinkedRows(db: SqliteDriver, entries: ShotLinkedRows): void {
  const allowed = new Set(restoreTables(db).map(item => item.table));
  for (const { table, rows } of entries) {
    if (!allowed.has(table)) throw new Error('撤销关联表结构已变化，无法安全恢复。');
    const columns = db.all<{ name: string }>(`PRAGMA table_info("${table}")`).map(c => c.name);
    for (const row of rows) {
      const names = columns.filter(name => Object.hasOwn(row, name));
      if (Object.keys(row).some(name => !columns.includes(name))) throw new Error('撤销关联列已变化，无法安全恢复。');
      db.run(`INSERT INTO "${table}" (${names.map(n => `"${n.replaceAll('"', '""')}"`).join(',')}) VALUES (${names.map(() => '?').join(',')})`, ...names.map(n => decodeSqlSnapshotValue(row[n]!)));
    }
  }
}
