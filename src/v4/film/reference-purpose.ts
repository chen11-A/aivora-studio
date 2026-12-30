import type { ProjectAsset } from "../core/types";
import type { AssetCandidate, FilmEntity, FilmState } from "./types";

// Known purposes offered by the manual desktop entry. Existing stored role
// strings remain open and readable; these choices are not model capabilities.
const labels = { primary: "主要参考", face: "正脸", "full-body": "全身", "side-view": "侧面", environment: "场景环境", prop: "道具外观" } as const;
export type ReferenceRole = keyof typeof labels;
const choices: Record<FilmEntity["kind"], readonly ReferenceRole[]> = {
  character: ["primary", "face", "full-body", "side-view"],
  location: ["primary", "environment"],
  prop: ["primary", "prop"],
};
export function referenceRoles(kind: FilmEntity["kind"]): readonly ReferenceRole[] { return choices[kind]; }
export function referenceRoleLabel(role: string): string {
  return Object.hasOwn(labels, role) ? labels[role as ReferenceRole] : role;
}
export function referenceAssetLabel(assets: readonly ProjectAsset[], assetId: string): string {
  const asset = assets.find(item => item.id === assetId);
  if (!asset) return "素材缺失";
  const sameName = assets.some(item => item.id !== asset.id && item.kind === "image" && item.name === asset.name);
  return sameName ? `${asset.name} (${asset.sha256.slice(0, 12)})` : asset.name;
}
export function referenceVariantLabel(film: FilmState, variantId?: string): string {
  if (variantId === undefined) return "母资产";
  const variant = film.variants.find(item => item.id === variantId);
  if (!variant) return `未知版本 (${variantId})`;
  const duplicate = film.variants.some(item => item.id !== variant.id && item.entityId === variant.entityId &&
    item.outlineId === variant.outlineId && item.scriptRevision === variant.scriptRevision && item.name === variant.name);
  return `版本 ${variant.name}${duplicate ? ` (${variant.id.slice(0, 8)})` : ""}`;
}
export function referenceLabel(film: FilmState, assets: readonly ProjectAsset[], candidate: Pick<AssetCandidate, "entityId" | "variantId" | "role" | "assetId">): string {
  const entities = film.outline?.entities ?? [], entity = entities.find(item => item.id === candidate.entityId);
  let name = entity?.name ?? "未知身份";
  if (entity) {
    const peers = entities.filter(item => item.name === entity.name && item.id !== entity.id);
    if (peers.length) {
      const kind = { character: "角色", location: "场景", prop: "道具" }[entity.kind];
      const sameKind = peers.filter(item => item.kind === entity.kind), shortId = entity.id.slice(0, 8);
      const id = sameKind.some(item => item.id.slice(0, 8) === shortId) ? entity.id : shortId;
      name += `（${kind}${sameKind.length ? ` ${id}` : ""}）`;
    }
  }
  return `${name} · ${referenceVariantLabel(film, candidate.variantId)} · ${referenceRoleLabel(candidate.role)} · ${referenceAssetLabel(assets, candidate.assetId)}`;
}
