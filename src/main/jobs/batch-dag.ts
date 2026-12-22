import { randomUUID } from "node:crypto";
import { resolveShotEffectiveZone } from "../../shared/continuity-validator";
import {
  isSvgPlaceholderPath,
  isVideoMediaPath,
  resolveActiveVisualTake,
  resolveConfirmedFirstFrameTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import { resolveShotSeamState } from "../../shared/shot-seam-helpers";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import type { GenerationPlan } from "../../shared/types/jobs";
import { extractVideoLastFrame } from "../media/frame-extractor";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import type { ProjectStore } from "../storage/project-store";
import type { VideoQualityTier } from "./animatic-timing";
import type { GenerationJobQueue } from "./job-queue";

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
    if (!areSameSceneAndZone(ws, prev, cur)) continue;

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

function findBestUpstreamVideoTake(ws: ProjectWorkspace, prevShot: Shot): Take | null {
  const adopted = resolveActiveVisualTake(prevShot, ws.takes);
  if (adopted && adopted.kind === "video" && isVideoMediaPath(adopted.mediaPath)) {
    return adopted;
  }
  const candidates = ws.takes
    .filter((t) => t.shotId === prevShot.id && t.kind === "video" && isVideoMediaPath(t.mediaPath))
    .sort((a, b) => b.versionNumber - a.versionNumber);
  return candidates[0] ?? null;
}

/**
 * Extracts `[trimIn, trimOut)` tail frame from `prevShot`'s newly generated (or adopted) video take,
 * binds it onto `curShot` (respecting F04 if `curShot` already has a custom non-handoff first frame),
 * updates `seam_state_json`, and JIT-compiles `curShot`'s `GenerationPlan` with zero plan drift.
 */
export async function prepareTailMatchDownstreamPlanJit(params: {
  projects: ProjectStore;
  jobQueue: GenerationJobQueue;
  projectId: string;
  prevShotId: string;
  curShotId: string;
  fallbackPlan: GenerationPlan;
  qualityTier?: VideoQualityTier;
}): Promise<GenerationPlan> {
  const ws = params.projects.openProject(params.projectId);
  const prevShot = ws.shots.find((s) => s.id === params.prevShotId);
  const curShot = ws.shots.find((s) => s.id === params.curShotId);
  if (!prevShot || !curShot) return params.fallbackPlan;

  const prevVideoTake = findBestUpstreamVideoTake(ws, prevShot);
  if (!prevVideoTake) return params.fallbackPlan;
  const videoAbs = resolveConfinedMediaPath(ws.dirPath, prevVideoTake.mediaPath);
  if (!videoAbs) return params.fallbackPlan;

  const prevWin = resolveShotTrimWindow(prevShot);
  const seekEnd =
    prevVideoTake.durationSec && prevVideoTake.durationSec > 0.2
      ? Math.min(prevWin.trimOutSec, prevVideoTake.durationSec)
      : prevWin.trimOutSec;
  const seekStart = Math.min(prevWin.trimInSec, Math.max(0, seekEnd - 0.1));

  const extracted = await extractVideoLastFrame({
    videoAbsPath: videoAbs,
    projectDir: ws.dirPath,
    aspectRatio: ws.project.aspectRatio,
    seekStartSec: seekStart,
    seekEndSec: seekEnd,
  });

  // F04 preservation check: auto-select extracted tail frame ONLY if curShot has no custom confirmed
  // raster first frame yet, OR if curShot's current first frame was itself an earlier tail-frame handoff.
  const existingFirst = resolveConfirmedFirstFrameTake(curShot, ws.takes);
  const canSelectAsFirstFrame =
    !existingFirst ||
    isSvgPlaceholderPath(existingFirst.mediaPath) ||
    existingFirst.providerInfo.startsWith("承接上镜尾帧");

  const now = new Date().toISOString();
  const takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const upstreamSeam = {
    sourceShotId: prevShot.id,
    sourceTakeId: prevVideoTake.id,
    sourceTakeVersion: prevVideoTake.versionNumber,
    sourceTakeSha256: prevVideoTake.mediaSha256 ?? null,
    sourceTrimInSec: seekStart,
    sourceTrimOutSec: seekEnd,
    status: "aligned" as const,
    updatedAt: now,
  };
  const nextSeamState = { ...(resolveShotSeamState(curShot) ?? {}), upstreamSeam };

  params.projects.withProjectDb(params.projectId, (db) => {
    const maxVer =
      db.get<{ v: number | null }>(
        `SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind IN ('image', 'video')`,
        curShot.id,
      )?.v ?? 0;
    db.transaction(() => {
      if (canSelectAsFirstFrame) {
        db.run(`UPDATE takes SET is_selected = 0 WHERE shot_id = ? AND kind = 'image'`, curShot.id);
      }
      db.run(
        `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, created_at)
         VALUES (?, ?, 'image', ?, ?, ?, ?, ?, ?, ?)`,
        takeId,
        curShot.id,
        Number(maxVer) + 1,
        extracted.mediaPath,
        extracted.mediaSha256,
        curShot.visualPrompt,
        `承接上镜尾帧（${prevShot.title} v${prevVideoTake.versionNumber} · ${seekStart.toFixed(2)}–${seekEnd.toFixed(2)}s）`,
        canSelectAsFirstFrame ? 1 : 0,
        now,
      );
      if (canSelectAsFirstFrame) {
        db.run(
          `UPDATE shots SET selected_image_take_id = ?, seam_state_json = ?, updated_at = ? WHERE id = ?`,
          takeId,
          JSON.stringify(nextSeamState),
          now,
          curShot.id,
        );
      } else {
        db.run(
          `UPDATE shots SET seam_state_json = ?, updated_at = ? WHERE id = ?`,
          JSON.stringify(nextSeamState),
          now,
          curShot.id,
        );
      }
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, params.projectId);
    });
  });

  return params.jobQueue.preparePlan({
    projectId: params.projectId,
    shotId: curShot.id,
    kind: "video",
    qualityTier: params.qualityTier ?? params.fallbackPlan.qualityTier,
  });
}
