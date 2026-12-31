import type { AssetCandidate, DirectorShot, FilmState } from "./types";
import { currentAssetCandidates } from "./validation";

const ROLE_PRIORITY: readonly string[] = ["primary", "face", "full-body", "side-view", "side", "environment", "prop"];

/**
 * Selects the minimal sufficient adopted reference candidates for a specific shot,
 * respecting per-shot `variantOverrides` (costume/age/time-of-day) without mutating mother assets
 * or affecting other shots in the same or different scenes.
 */
export function selectShotReferenceCandidates(
  film: FilmState,
  shot: Pick<DirectorShot, "referenceEntityIds" | "variantOverrides">,
): AssetCandidate[] {
  const active = currentAssetCandidates(film);
  const selected: AssetCandidate[] = [];
  for (const entityId of shot.referenceEntityIds) {
    const targetVariantId = shot.variantOverrides?.[entityId];
    const matches = active.filter(
      (candidate) => candidate.entityId === entityId && candidate.variantId === targetVariantId,
    );
    // A deliberate costume/prop change cannot be represented by an earlier master.
    // Keep other entities available for local inspection. Dispatch checks missing slots separately.
    matches.sort((a, b) => {
      const ai = ROLE_PRIORITY.indexOf(a.role);
      const bi = ROLE_PRIORITY.indexOf(b.role);
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
    });
    for (const candidate of matches) {
      if (!selected.some((item) => item.id === candidate.id)) {
        selected.push(candidate);
      }
    }
  }
  return selected;
}
