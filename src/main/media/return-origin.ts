import type { SqliteDriver } from "../storage/sqlite-driver";

/** A locked-tail candidate has a different file digest than the raw clip it consumed. */
export function alreadyClaimed(db: SqliteDriver, digest: string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("回片缺少可信内容摘要，请重新选择。");
  const source = " · 回片 " + digest + " · ";
  return Boolean(db.get(
    `SELECT 1 FROM takes WHERE media_sha256=? OR instr(provider_info,?)>0
     UNION ALL SELECT 1 FROM archived_takes WHERE media_sha256=? OR instr(provider_info,?)>0 LIMIT 1`,
    digest, source, digest, source,
  ));
}
