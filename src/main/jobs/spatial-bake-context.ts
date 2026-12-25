import { createHash } from "node:crypto";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { ShotSpatialBlocking } from "../../shared/types/spatial-stage";
import { hashConfinedFile } from "./locked-media-integrity";

/** Bind a bake to the exact scene and image/geometry files consumed by the stage. */
export function spatialBakeContextDigest(ws: ProjectWorkspace, shot: Shot, blocking: ShotSpatialBlocking): string | null {
  const scene = ws.scenes.find((item) => item.id === shot.sceneId && item.episodeId === shot.episodeId);
  if (!scene) return null;
  const sceneAsset = ws.assets.find((asset) => asset.id === scene.locationAssetId && asset.kind === "scene")
    ?? ws.assets.find((asset) => shot.characterAssetIds.includes(asset.id) && asset.kind === "scene") ?? null;
  const media = (rel: string | null | undefined) => {
    if (!rel) return null;
    try { const sha = hashConfinedFile(ws.dirPath, rel); if (!sha) throw new Error("missing"); return { path: rel, sha }; }
    catch { throw new Error("空间参考文件缺失或无法校验"); }
  };
  try {
    const actors = blocking.actors.map((actor) => {
      const asset = ws.assets.find((item) => item.id === actor.assetId);
      return { assetId: actor.assetId, kind: asset?.kind ?? null, image: media(asset?.mediaPath) };
    });
    const context = { version: 1, episodeId: shot.episodeId, sceneId: scene.id, locationAssetId: scene.locationAssetId,
      sceneAsset: sceneAsset ? { id: sceneAsset.id, image: media(sceneAsset.mediaPath), world: sceneAsset.spatialWorld ?? null,
        worldFile: media(sceneAsset.spatialWorld?.worldAssetPath) } : null, actors };
    return createHash("sha256").update(JSON.stringify(context)).digest("hex");
  } catch { return null; }
}
