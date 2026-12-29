import { createHash } from "node:crypto";
import { createReadStream, lstatSync } from "node:fs";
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

// Revalidate identity across both the async probe and byte read without hashing a long take twice.
export function observeVideoFile(file: string, expected: string) {
  const stamp = () => {
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.size <= 0n) throw Error("请重新选择有效视频。");
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("|");
  };
  const initial = stamp();
  return async () => {
    const hash = createHash("sha256");
    for await (const bytes of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(bytes);
    if (hash.digest("hex") !== expected.toLowerCase() || initial !== stamp())
      throw Error("核对期间视频内容已变化，请重新导入。");
  };
}
