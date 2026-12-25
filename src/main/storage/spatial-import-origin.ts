import { hashConfinedFile } from "../jobs/locked-media-integrity";
import type { SqliteDriver } from "./sqlite-driver";

/** Preserve known 3D origin when the same bytes are imported under another name. */
export function isKnownSpatialImage(db: SqliteDriver, projectDir: string, shotId: string, sha: string): boolean {
  if (db.get("SELECT id FROM takes WHERE kind = 'image' AND media_sha256 = ? AND provider_info LIKE '%[3D预演垫图]%' LIMIT 1", sha)) return true;
  const row = db.get<{ spatial_blocking_json: string | null }>("SELECT spatial_blocking_json FROM shots WHERE id = ?", shotId);
  if (!row?.spatial_blocking_json) return false;
  let value: { bakedFirstFramePath?: unknown; bakedLastFramePath?: unknown };
  try { value = JSON.parse(row.spatial_blocking_json) as typeof value; }
  catch { throw new Error("空间预演来源记录损坏，无法安全导入，请先修复作品。"); }
  return [value.bakedFirstFramePath, value.bakedLastFramePath].some((rel) => typeof rel === "string" && hashConfinedFile(projectDir, rel) === sha);
}
