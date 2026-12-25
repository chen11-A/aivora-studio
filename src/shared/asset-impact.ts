import type { Asset, ProjectWorkspace, Shot } from "./types/domain";

export type VariantImpact = { shot: Shot; reasons: string[] };

export function analyzeVariantImpact(
  workspace: ProjectWorkspace,
  asset: Asset,
  variantId: string,
): { explicit: VariantImpact[]; possible: VariantImpact[]; unclassified: Shot[] } {
  const variant = asset.variants?.find((item) => item.id === variantId);
  if (!variant) return { explicit: [], possible: [], unclassified: workspace.shots };
  const explicit = workspace.shots
    .filter((shot) => shot.assetVariantMap?.[asset.id] === variantId)
    .map((shot) => ({ shot, reasons: ["镜头明确绑定此造型版本"] }));
  const explicitIds = new Set(explicit.map((item) => item.shot.id));
  const possible: VariantImpact[] = [];
  const unclassified: Shot[] = [];
  for (const shot of workspace.shots) {
    if (explicitIds.has(shot.id)) continue;
    const reasons: string[] = [];
    if (shot.characterAssetIds.includes(asset.id) && !shot.assetVariantMap?.[asset.id]) {
      reasons.push("引用角色但未指定造型");
    }
    const text = `${shot.visualPrompt} ${shot.dialogue}`;
    if (
      (asset.name && text.includes(asset.name)) ||
      (variant.label && text.includes(variant.label))
    ) {
      reasons.push("文字提及角色或造型，需人工核对画面");
    }
    if (shot.seamState?.upstreamSeam && explicitIds.has(shot.seamState.upstreamSeam.sourceShotId)) {
      reasons.push("首帧或接缝明确依赖受影响镜头");
    }
    if (reasons.length) possible.push({ shot, reasons });
    else unclassified.push(shot);
  }
  return { explicit, possible, unclassified };
}
