import type { SqliteDriver } from "./sqlite-driver";

// Called inside adoption transactions, using only main-process probe output.
export function recordVideoAudio(db: SqliteDriver, shotId: string, takeId: string,
  probe: { digest: string; present: boolean }) {
  const result = db.run(
    "UPDATE takes SET has_audio = ? WHERE id = ? AND shot_id = ? AND kind = 'video' AND media_sha256 = ?",
    probe.present ? 1 : 0, takeId, shotId, probe.digest,
  );
  if (Number(result.changes) !== 1) throw Error("视频版本与音轨探测依据不符，请重新选择。");
}
