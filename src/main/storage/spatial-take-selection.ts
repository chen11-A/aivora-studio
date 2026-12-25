import { existsSync } from "node:fs";
import { isSpatialBlockingBakeStale } from "../../shared/spatial-auto-blocking";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { sha256FileSyncChunked } from "./cas-file";
import { spatialBakeContextDigest } from "../jobs/spatial-bake-context";

export function assertSpatialTakeSelectable(ws: ProjectWorkspace, shotId: string, takeId: string): void {
  const shot = ws.shots.find((item) => item.id === shotId);
  const take = ws.takes.find((item) => item.id === takeId && item.shotId === shotId);
  if (!shot || !take || take.kind !== "image" || !take.providerInfo.includes("[3D预演垫图]")) return;
  const blocking = shot.spatialBlocking;
  const guide = blocking?.bakedFirstFramePath && resolveConfinedMediaPath(ws.dirPath, blocking.bakedFirstFramePath);
  const candidate = resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
  if (!blocking || !blocking.bakedContextDigest || spatialBakeContextDigest(ws, shot, blocking) !== blocking.bakedContextDigest || isSpatialBlockingBakeStale(blocking) || !guide || !candidate || !existsSync(guide) || !existsSync(candidate) || sha256FileSyncChunked(guide) !== sha256FileSyncChunked(candidate)) throw new Error("该 3D 预演垫图不是当前场景与机位的有效烘焙，请重新烘焙后再选用。");
}
