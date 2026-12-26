import { relationTailPolicy } from "../../shared/relation-tail-policy";
import { resolveShotEffectiveZone } from "../../shared/continuity-validator";
import { resolveShotSeamState } from "../../shared/shot-seam-helpers";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { GenerationPlan } from "../../shared/types/jobs";

export type BatchDagTopology = {
  /** Maps `downstreamShotId -> upstreamShotId` for active `tail_match` links within the batch. */
  predecessorByShotId: Map<string, string>;
  /** Maps `upstreamShotId -> [downstreamShotId]` for active `tail_match` links within the batch. */
  dependentsByShotId: Map<string, string[]>;
  /** Shot IDs in `plans` with in-degree 0 (can start immediately in parallel across scenes). */
  rootShotIds: string[];
};

function areSameSceneAndZone(ws: ProjectWorkspace, prevShot: Shot, curShot: Shot): boolean {
  if (prevShot.sceneId !== curShot.sceneId) return false;
  const prevOut = resolveShotEffectiveZone(ws, prevShot, "out");
  const curIn = resolveShotEffectiveZone(ws, curShot, "in");
  if (prevOut.zoneId && curIn.zoneId && prevOut.zoneId !== curIn.zoneId) return false;
  if (
    prevOut.sceneAssetId &&
    curIn.sceneAssetId &&
    prevOut.sceneAssetId !== curIn.sceneAssetId
  ) {
    return false;
  }
  return true;
}

/**
 * Builds a topological DAG over video batch plans:
 * - Same-scene, same-zone adjacent shots `S_k -> S_{k+1}` where `S_k.seamTransitionType === "tail_match"`
 *   (or `S_{k+1}` explicitly tracks `upstreamSeam.sourceShotId === S_k.id`) form a strict serial edge.
 * - Independent shots and cross-scene shots have in-degree 0 so they execute in parallel.
 */
export function buildBatchVideoTopologicalGraph(
  ws: ProjectWorkspace,
  plans: ReadonlyArray<GenerationPlan>,
): BatchDagTopology {
  const planShotIds = new Set(plans.map((p) => p.shotId));
  const predecessorByShotId = new Map<string, string>();
  const dependentsByShotId = new Map<string, string[]>();

  if (plans.length === 0) {
    return { predecessorByShotId, dependentsByShotId, rootShotIds: [] };
  }

  const firstShot = ws.shots.find((s) => s.id === plans[0]!.shotId);
  if (!firstShot) {
    return {
      predecessorByShotId,
      dependentsByShotId,
      rootShotIds: plans.map((p) => p.shotId),
    };
  }

  const epShots = ws.shots
    .filter((s) => s.episodeId === firstShot.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);

  for (let i = 0; i < epShots.length - 1; i += 1) {
    const prev = epShots[i]!;
    const cur = epShots[i + 1]!;
    if (!planShotIds.has(prev.id) || !planShotIds.has(cur.id)) continue;
    if (!areSameSceneAndZone(ws, prev, cur) || relationTailPolicy(ws, cur, prev)?.allowTail === false) continue;

    const curUpstream = resolveShotSeamState(cur)?.upstreamSeam;
    const isTailMatchEdge =
      prev.seamTransitionType === "tail_match" || curUpstream?.sourceShotId === prev.id;
    if (!isTailMatchEdge) continue;

    predecessorByShotId.set(cur.id, prev.id);
    const list = dependentsByShotId.get(prev.id) ?? [];
    list.push(cur.id);
    dependentsByShotId.set(prev.id, list);
  }

  const rootShotIds = plans
    .map((p) => p.shotId)
    .filter((id) => !predecessorByShotId.has(id));

  return { predecessorByShotId, dependentsByShotId, rootShotIds };
}
