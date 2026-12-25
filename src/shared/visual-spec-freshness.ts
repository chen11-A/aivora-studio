import type { Asset, Shot, Take } from "./types/domain";
import type { VisualSpecVersion } from "./types/visual-spec";

/** Imported/legacy takes have no trusted generation snapshot and require review when rules apply. */
export function visualSpecNeedsReview(shot: Shot, take: Take, assets: Asset[], context: { projectId: string; visualSpecs: VisualSpecVersion[] }): boolean {
  const order = { project: 0, scene: 1, shot: 2 };
  const current = context.visualSpecs.filter((item) => item.projectId === context.projectId && (
    (item.scope === "project" && item.scopeId === context.projectId) ||
    (item.scope === "scene" && item.scopeId === shot.sceneId) ||
    (item.scope === "shot" && item.scopeId === shot.id)
  )).sort((a, b) => order[a.scope] - order[b.scope]);
  const prior = take.visualSpecSnapshot;
  if (!prior) return current.length > 0;
  const normalize = (items: { scope: "project" | "scene" | "shot"; scopeId: string; revision: number; contentSha256: string }[]) =>
    items.map((item) => ({ scope: item.scope, scopeId: item.scope === "project" ? "project" : item.scopeId, revision: item.revision, contentSha256: item.contentSha256 }));
  if (JSON.stringify(normalize(current)) !== JSON.stringify(normalize(prior.layers))) return true;
  for (const ref of prior.references) {
    const asset = assets.find((item) => item.id === ref.assetId);
    if (!asset || !asset.mediaSha256 || asset.mediaPath !== ref.mediaPath || asset.mediaSha256 !== ref.mediaSha256 || asset.updatedAt !== ref.updatedAt) return true;
  }
  return false;
}
