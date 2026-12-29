import { relationTailPolicy } from "../../shared/relation-tail-policy";
import { resolveShotContinuityPlan } from "../../shared/shot-seam-helpers";
import { normalizeContinuitySnapshot } from "../../shared/continuity-validator";
import { computePerformanceSheetDependencyDigest } from "../../shared/performance-sheet";
import type { DirectorProposedScene, DirectorProposedShot } from "../../shared/types/jobs";
import {
  recommendPerformanceProfile,
  ShotPerformanceSheetSchema,
  type ShotPerformanceSheet,
} from "../../shared/types/performance-sheet";
import { readWorkspaceFromDb } from "../storage/project-reader";
import type { SqliteDriver } from "../storage/sqlite-driver";
import { evaluateShotContinuityChain, loadSceneContinuityState, saveSceneContinuityState } from "./continuity-supervisor";

/**
 * Persists optional scene-level `locationZoneId`, `locationZoneLabel`, and `sceneReferenceAssetIds`
 * onto the existing `scenes` row without inventing unknown values or touching legacy scenes.
 */
export function persistSceneLocationZoneInDb(
  db: SqliteDriver,
  sceneId: string,
  proposed: DirectorProposedScene,
): void {
  const hasZoneField =
    proposed.locationZoneId !== undefined ||
    proposed.locationZoneLabel !== undefined ||
    proposed.sceneReferenceAssetIds !== undefined;
  if (!hasZoneField) return;
  const row = db.get<{
    location_zone_id: string | null;
    location_zone_label: string | null;
    scene_ref_asset_ids_json: string | null;
  }>(
    `SELECT location_zone_id, location_zone_label, scene_ref_asset_ids_json FROM scenes WHERE id = ?`,
    sceneId,
  );
  const nextZoneId =
    proposed.locationZoneId !== undefined
      ? proposed.locationZoneId
      : (row?.location_zone_id ?? null);
  const nextZoneLabel =
    proposed.locationZoneLabel !== undefined
      ? proposed.locationZoneLabel
      : (row?.location_zone_label ?? null);
  const nextRefIdsJson =
    proposed.sceneReferenceAssetIds !== undefined
      ? JSON.stringify(proposed.sceneReferenceAssetIds)
      : (row?.scene_ref_asset_ids_json ?? null);
  db.run(
    `UPDATE scenes SET location_zone_id = ?, location_zone_label = ?, scene_ref_asset_ids_json = ? WHERE id = ?`,
    nextZoneId,
    nextZoneLabel,
    nextRefIdsJson,
    sceneId,
  );
}

/**
 * Merges structured `continuityIn`, `continuityOut`, and `allowedChanges` from an accepted
 * director proposal onto each shot's existing `performance_sheet_json` without overwriting
 * user-edited beats or selected takes, and preserving explicit `"unknown"` values.
 */
export function persistProposedShotContinuityInDb(
  db: SqliteDriver,
  projectId: string,
  dirPath: string,
  appliedShots: ReadonlyArray<{ shotId: string; proposed: DirectorProposedShot }>,
  now: string,
): void {
  const withContinuity = appliedShots.filter(
    ({ proposed }) =>
      proposed.continuityIn !== undefined ||
      proposed.continuityOut !== undefined ||
      proposed.allowedChanges !== undefined,
  );
  if (withContinuity.length === 0) return;
  const wsAfter = readWorkspaceFromDb(db, projectId, dirPath);
  const byId = new Map(wsAfter.shots.map((shot) => [shot.id, shot]));
  for (const { shotId, proposed } of withContinuity) {
    const shot = byId.get(shotId);
    if (!shot) continue;
    const saved = resolveShotContinuityPlan(shot);
    if (!proposed.continuityIn && !proposed.continuityOut && !proposed.allowedChanges?.length &&
        !saved?.allowedChanges?.length) continue;
    const normIn = normalizeContinuitySnapshot(proposed.continuityIn ?? saved?.continuityIn);
    const normOut = normalizeContinuitySnapshot(proposed.continuityOut ?? saved?.continuityOut);
    const allowedChanges = proposed.allowedChanges ?? saved?.allowedChanges;
    const existing = shot.performanceSheet;
    const baseSheet: ShotPerformanceSheet = existing
      ? {
          ...existing,
          continuityIn: normIn,
          continuityOut: normOut,
          allowedChanges,
          // Existing performance beats still require review after a changed shot.
          updatedAt: now,
        }
      : ShotPerformanceSheetSchema.parse({
          profile: recommendPerformanceProfile(shot),
          intent: shot.visualPrompt.trim() || shot.title,
          openingState: "",
          beats: [{ order: 1, timeRange: `0.0-${shot.durationSec.toFixed(1)}s`, action: shot.visualPrompt.trim() || shot.title }],
          keepConstraints: [],
          endingState: "",
          ...(normIn !== undefined ? { continuityIn: normIn } : {}),
          ...(normOut !== undefined ? { continuityOut: normOut } : {}),
          ...(allowedChanges !== undefined ? { allowedChanges } : {}),
          sourceMode: "offline_draft",
          providerSummary: "采纳导演提案写入结构化连戏场记",
          dependencyDigest: computePerformanceSheetDependencyDigest(wsAfter, shot),
          updatedAt: now,
        });

    const contPlan = {
      ...(baseSheet.continuityIn !== undefined ? { continuityIn: baseSheet.continuityIn } : {}),
      ...(baseSheet.continuityOut !== undefined ? { continuityOut: baseSheet.continuityOut } : {}),
      ...(baseSheet.allowedChanges !== undefined ? { allowedChanges: baseSheet.allowedChanges } : {}),
    };
    db.run(
      `UPDATE shots SET performance_sheet_json = ?, continuity_plan_json = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify(baseSheet),
      JSON.stringify(contPlan),
      now,
      shotId,
    );
  }
}

/**
 * Populates the previously-dormant `scene_continuity_states` table deterministically
 * from accepted shots so `live-preprod-gate.ts` enforces real anatomical-side & prop continuity.
 */
export function syncSceneContinuityStatesFromAppliedEpisode(
  db: SqliteDriver,
  projectId: string,
  episodeId: string,
  dirPath: string,
): void {
  const ws = readWorkspaceFromDb(db, projectId, dirPath);
  const epScenes = ws.scenes.filter((s) => s.episodeId === episodeId);
  if (epScenes.length === 0) return;
  const sceneById = new Map(epScenes.map((s) => [s.id, s]));
  const epShots = ws.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  if (epShots.length === 0) return;

  const chainInput = epShots.map((sh, index) => {
    const sc = sceneById.get(sh.sceneId);
    const chars = sh.characterAssetIds
      .map((id) => ws.assets.find((a) => a.id === id)?.name)
      .filter((n): n is string => Boolean(n));
    return {
      shotId: sh.id,
      sceneId: sh.sceneId,
      sceneOrderIndex: sc?.orderIndex ?? 0,
      shotOrderIndex: sh.orderIndex,
      text: `${sh.visualPrompt} ${sh.dialogue}`.trim(),
      locationName: sc?.title ?? "",
      visibleCharacters: chars,
      cameraMove: sh.cameraMove,
      explicitTransition: relationTailPolicy(ws, sh, epShots[index - 1])?.transition,
    };
  });
  const decisions = evaluateShotContinuityChain(chainInput);
  for (const sc of epScenes) {
    const scDecisions = decisions.filter((d) => d.sceneId === sc.id);
    if (scDecisions.length === 0) continue;
    const scShots = epShots.filter((sh) => sh.sceneId === sc.id);
    const propsState: Record<string, string> = {};
    for (const sh of scShots) {
      const plan = resolveShotContinuityPlan(sh);
      const holders = plan?.continuityOut?.propHolders ?? plan?.continuityIn?.propHolders ?? [];
      for (const p of holders) {
        if (p.propName && p.holder && p.holder !== "unknown") {
          const holder = p.holderAssetId ?? p.holder;
          propsState[p.propAssetId ?? p.propName] = p.hand && p.hand !== "unknown" ? `${holder}(${p.hand})` : holder;
        }
      }
    }
    // Only write when the director actually supplied prop continuity; an empty state row would silently
    // switch the whole episode into the strict v2 pre-production gate. Never clobber user-edited state.
    if (Object.keys(propsState).length === 0) continue;
    const existing = loadSceneContinuityState(db, sc.id);
    if (existing) {
      saveSceneContinuityState(db, { ...existing, propsState: { ...existing.propsState, ...propsState }, version: (existing.version ?? 1) + 1 });
      continue;
    }
    const first = scDecisions[0]!;
    const locAsset = sc.locationAssetId ? ws.assets.find((a) => a.id === sc.locationAssetId) : null;
    saveSceneContinuityState(db, {
      sceneId: sc.id,
      episodeId,
      locationAssetId: sc.locationAssetId ?? null,
      transitionType: first.transitionType,
      lightingState: locAsset?.lightingNotes ?? "",
      weatherState: "",
      timeOfDay: "",
      screenLayout: [],
      bodyPositions: [],
      propsState,
      wardrobeState: {},
      version: 1,
    });
  }
}
