import type { AllowedContinuityChange, PropOwnership } from "./types/continuity";
import type { Asset } from "./types/domain";

type Entity = Pick<Asset, "id" | "name" | "kind">;
export function propIdentity(assets?: readonly Entity[]) {
  const ids = new Map(assets?.map(a => [a.id, a]));
  const names = new Map<string, string | null>();
  for (const asset of assets ?? []) {
    const key = asset.kind + ":" + asset.name.trim();
    names.set(key, names.has(key) ? null : asset.id);
  }
  function identify(kind: "prop" | "character", label: string, id?: string) {
    if (id) {
      const a = ids.get(id);
      if (assets && (!a || a.kind !== kind || (a.name.trim() !== label.trim() && label !== id))) return null;
      return id;
    }
    const key = kind + ":" + label.trim();
    if (names.has(key)) return names.get(key);
    return undefined; // No asset yet. Keep plain text until a unique binding exists.
  }
  function ownership(p: PropOwnership): PropOwnership | null {
    const propAssetId = identify("prop", p.propName, p.propAssetId);
    const holderAssetId = identify("character", p.holder, p.holderAssetId);
    if (propAssetId === null || holderAssetId === null) return null;
    return { ...p, ...(propAssetId ? { propAssetId } : {}), ...(holderAssetId ? { holderAssetId } : {}) };
  }
  function transfer(c: AllowedContinuityChange) {
    if (c.kind !== "prop_transfer") return c;
    const propAssetId = identify("prop", c.propName ?? "", c.propAssetId);
    const fromHolderAssetId = identify("character", c.fromHolder ?? "", c.fromHolderAssetId);
    const toHolderAssetId = identify("character", c.toHolder ?? "", c.toHolderAssetId);
    if (propAssetId === null || fromHolderAssetId === null || toHolderAssetId === null) return null;
    return { ...c, propAssetId, fromHolderAssetId, toHolderAssetId };
  }
  return { identify, ownership, transfer };
}
export const propKey = (p: PropOwnership) => p.propAssetId ? "id:" + p.propAssetId : "name:" + p.propName;
export const holderKey = (p: PropOwnership) => p.holderAssetId ? "id:" + p.holderAssetId : "name:" + p.holder;
export const sameProp = (a: PropOwnership, b: PropOwnership) => propKey(a) === propKey(b);
export const sameHolder = (a: PropOwnership, b: PropOwnership) => holderKey(a) === holderKey(b);

export function transferMatches(c: AllowedContinuityChange, from: PropOwnership, to: PropOwnership) {
  const known = (hand?: string) => hand && hand !== "unknown" && hand !== "none";
  return c.kind === "prop_transfer" && !!c.storyJustification?.trim() &&
    c.propName === to.propName && c.propAssetId === to.propAssetId &&
    c.fromHolder === from.holder && c.fromHolderAssetId === from.holderAssetId &&
    c.toHolder === to.holder && c.toHolderAssetId === to.holderAssetId &&
    (!known(from.hand) || !c.fromHand || c.fromHand === from.hand) &&
    (!known(to.hand) || !c.toHand || c.toHand === to.hand) &&
    (!sameHolder(from, to) || (c.fromHand === from.hand && c.toHand === to.hand));
}
