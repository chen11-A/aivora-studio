import type { Asset, AssetVariant } from "./types/domain";

export type AssetVariantTreeNode = {
  variant: AssetVariant;
  depth: number;
  children: AssetVariantTreeNode[];
};

export type ResolvedVariantChain = {
  /** Ancestors from top-level costume down to the target state variant (root -> leaf). */
  chain: AssetVariant[];
  /** Human-readable path label, e.g. `雨夜服装 · 湿润`. */
  combinedLabel: string;
  /** Merged appearance & state description from base asset + parent variants + leaf variant. */
  combinedDescription: string;
  /** Aggregated unique state tags across the chain. */
  stateTags: string[];
  /** Effective locked media path (leaf -> nearest locked ancestor -> base asset). */
  effectiveMediaPath: string | null;
  /** Non-null when leaf variant lacked its own locked image and honestly fell back to an ancestor/base image. */
  inheritedMediaFromLabel: string | null;
};

/**
 * Builds a cycle-safe hierarchical tree of `AssetVariant` nodes using `parentVariantId`
 * (e.g., 林晚 -> 雨夜服装 -> 进入书店前：湿润 / 离开书店时：半干).
 * Legacy flat variants without `parentVariantId` cleanly become root nodes (`depth = 0`).
 */
export function buildAssetVariantTree(variants: ReadonlyArray<AssetVariant>): AssetVariantTreeNode[] {
  const byId = new Map(variants.map((v) => [v.id, v]));
  const childrenMap = new Map<string | null, AssetVariant[]>();

  for (const v of variants) {
    const rawParent = v.parentVariantId ?? null;
    const validParent = rawParent && rawParent !== v.id && byId.has(rawParent) ? rawParent : null;
    const list = childrenMap.get(validParent) ?? [];
    list.push(v);
    childrenMap.set(validParent, list);
  }

  const visited = new Set<string>();
  const buildLevel = (parentId: string | null, depth: number): AssetVariantTreeNode[] => {
    const siblings = childrenMap.get(parentId) ?? [];
    const nodes: AssetVariantTreeNode[] = [];
    for (const v of siblings) {
      if (visited.has(v.id)) continue;
      visited.add(v.id);
      nodes.push({
        variant: v,
        depth,
        children: depth < 6 ? buildLevel(v.id, depth + 1) : [],
      });
    }
    return nodes;
  };

  const roots = buildLevel(null, 0);
  // Any disconnected cyclic nodes still surface safely at root level instead of vanishing
  for (const v of variants) {
    if (!visited.has(v.id)) {
      visited.add(v.id);
      roots.push({ variant: v, depth: 0, children: [] });
    }
  }
  return roots;
}

/**
 * Resolves the full ancestor-to-leaf inheritance chain for `variantId` on `asset` with cycle protection.
 */
export function resolveEffectiveVariantChain(
  asset: Asset,
  variantId: string | null | undefined,
): ResolvedVariantChain | null {
  const variants = asset.variants ?? [];
  if (!variantId || variants.length === 0) return null;
  const byId = new Map(variants.map((v) => [v.id, v]));
  const leaf = byId.get(variantId);
  if (!leaf) return null;

  const chain: AssetVariant[] = [];
  const seen = new Set<string>();
  let cur: AssetVariant | undefined = leaf;
  while (cur && !seen.has(cur.id) && chain.length < 8) {
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.parentVariantId ? byId.get(cur.parentVariantId) : undefined;
  }

  const combinedLabel = chain.map((v) => v.label).join(" · ");
  const tagSet = new Set<string>();
  for (const v of chain) {
    for (const tag of v.stateTags ?? []) tagSet.add(tag);
  }
  const stateTags = Array.from(tagSet);
  const descParts = [
    asset.description.trim() || "保持基准五官与身份一致",
    ...chain.map((v) =>
      v.description.trim() ? `造型「${v.label}」：${v.description.trim()}` : `造型「${v.label}」`,
    ),
    ...(stateTags.length > 0 ? [`状态标签：${stateTags.join("、")}`] : []),
  ];

  // Media fallback: leaf locked media -> nearest locked ancestor -> base asset media
  let effectiveMediaPath: string | null = null;
  let inheritedMediaFromLabel: string | null = null;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const candidate = chain[i]!;
    if (candidate.mediaPath && candidate.locked !== false) {
      effectiveMediaPath = candidate.mediaPath;
      if (i < chain.length - 1) inheritedMediaFromLabel = candidate.label;
      break;
    }
  }
  if (!effectiveMediaPath && asset.mediaPath) {
    effectiveMediaPath = asset.mediaPath;
    inheritedMediaFromLabel = `${asset.name}（基础定妆）`;
  }

  return {
    chain,
    combinedLabel,
    combinedDescription: descParts.join("；"),
    stateTags,
    effectiveMediaPath,
    inheritedMediaFromLabel,
  };
}

/**
 * Returns all descendant variant IDs under `parentVariantId` (cycle-safe BFS),
 * so modifying a parent costume reliably flags shots bound to derived child states.
 */
export function collectDescendantVariantIds(asset: Asset, parentVariantId: string): Set<string> {
  const variants = asset.variants ?? [];
  const descendants = new Set<string>();
  const queue: string[] = [parentVariantId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const v of variants) {
      if (v.parentVariantId === cur && !descendants.has(v.id) && v.id !== parentVariantId) {
        descendants.add(v.id);
        queue.push(v.id);
      }
    }
  }
  return descendants;
}
