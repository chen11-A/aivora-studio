import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { staleSpatialReferenceReason } from "../providers/spatial-reference-guard";
import type { ProjectWorkspace } from "../../shared/types/domain";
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

/** Recheck the candidate and the bake before changing the selected frame. */
export function assertSpatialTakeSelectable(ws: ProjectWorkspace, shotId: string, takeId: string): void {
  const shot = ws.shots.find(item => item.id === shotId);
  const frame = ws.takes.find(t => t.id === takeId && t.shotId === shotId && t.kind === "image");
  if (!shot || !frame) return;
  const marked = frame.providerInfo.includes("[3D预演垫图]") || (frame.mediaSha256 &&
    ws.takes.some(t => t.mediaSha256 === frame.mediaSha256 && t.providerInfo.includes("[3D预演垫图]")));
  if (!marked) return;
  const reason = staleSpatialReferenceReason({
    workspace: ws, shot, kind: "video", isEndFrameImage: false, firstFrame: frame, projectDir: ws.dirPath,
  });
  if (reason) throw new Error(reason);
  if (!frame.mediaSha256 || hashConfinedFile(ws.dirPath, frame.mediaPath) !== frame.mediaSha256) {
    throw new Error("空间预演候选图已变化，请重新烘焙后再选用。");
  }
}
