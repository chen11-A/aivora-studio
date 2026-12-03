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
      (proposed.allowedChanges && proposed.allowedChanges.length > 0),
  );
  if (withContinuity.length === 0) return;

  const wsAfter = readWorkspaceFromDb(db, projectId, dirPath);
  for (const { shotId, proposed } of withContinuity) {
    const shot = wsAfter.shots.find((s) => s.id === shotId);
    if (!shot) continue;

    const normIn = normalizeContinuitySnapshot(proposed.continuityIn);
    const normOut = normalizeContinuitySnapshot(proposed.continuityOut);
    const existing = shot.performanceSheet;
    const baseSheet: ShotPerformanceSheet = existing
      ? {
          ...existing,
          ...(normIn !== undefined ? { continuityIn: normIn } : {}),
          ...(normOut !== undefined ? { continuityOut: normOut } : {}),
          ...(proposed.allowedChanges !== undefined
            ? { allowedChanges: proposed.allowedChanges }
            : {}),
          dependencyDigest: computePerformanceSheetDependencyDigest(wsAfter, shot),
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
          ...(proposed.allowedChanges !== undefined
            ? { allowedChanges: proposed.allowedChanges }
            : {}),
          sourceMode: "offline_draft",
          providerSummary: "采纳导演提案写入结构化连戏场记",
          dependencyDigest: computePerformanceSheetDependencyDigest(wsAfter, shot),
          updatedAt: now,
        });

    db.run(
      `UPDATE shots SET performance_sheet_json = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify(baseSheet),
      now,
      shotId,
    );
  }
}
