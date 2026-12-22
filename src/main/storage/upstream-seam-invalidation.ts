import { extractContinuityPlanFromSheet, extractSeamStateFromSheet } from "../../shared/shot-seam-helpers";
import type { ShotPerformanceSheet } from "../../shared/types/performance-sheet";
import { parseContinuityPlanColumn, parseSeamStateColumn } from "./shot-seam-storage";
import type { SqliteDriver } from "./sqlite-driver";

/**
 * Non-destructive upstream take-switch / trim-change invalidation:
 * Marks ONLY dependent downstream seam(s) as `needs_review` in decoupled `seam_state_json`
 * (and mirrors into `performance_sheet_json` when present for legacy readers).
 * NEVER overwrites, clears, or mutates any selected take on downstream shots.
 */
export function markDependentDownstreamSeamsNeedsReview(
  db: SqliteDriver,
  input: { sourceShotId: string; reason: string; now: string },
): number {
  const sourceRow = db.get<{
    id: string;
    episode_id: string;
    scene_id: string;
    order_index: number;
    title: string;
    selected_video_take_id: string | null;
    selected_image_take_id: string | null;
    performance_sheet_json: string | null;
    continuity_plan_json?: string | null;
  }>(
    `SELECT * FROM shots WHERE id = ?`,
    input.sourceShotId,
  );
  if (!sourceRow) return 0;

  let sourceSheet: ShotPerformanceSheet | null = null;
  if (sourceRow.performance_sheet_json) {
    try {
      sourceSheet = JSON.parse(sourceRow.performance_sheet_json) as ShotPerformanceSheet;
    } catch {
      sourceSheet = null;
    }
  }
  const sourceCont = parseContinuityPlanColumn(sourceRow.continuity_plan_json) ?? extractContinuityPlanFromSheet(sourceSheet);
  const sourceOutZoneId =
    sourceCont?.continuityOut?.locationZoneId ?? sourceCont?.continuityIn?.locationZoneId ?? null;
  const sourceOutZoneLabel =
    sourceCont?.continuityOut?.locationZoneLabel ?? sourceCont?.continuityIn?.locationZoneLabel ?? "";

  const epShots = db.all<{
    id: string;
    scene_id: string;
    order_index: number;
    title: string;
    visual_prompt: string;
    duration_sec: number;
    seam_transition_type: string | null;
    performance_sheet_json: string | null;
    continuity_plan_json?: string | null;
    seam_state_json?: string | null;
  }>(
    `SELECT * FROM shots WHERE episode_id = ? ORDER BY order_index ASC, id ASC`,
    sourceRow.episode_id,
  );

  const srcIdx = epShots.findIndex((s) => s.id === sourceRow.id);
  const immediateNextId = srcIdx >= 0 && srcIdx + 1 < epShots.length ? epShots[srcIdx + 1]!.id : null;

  let markedCount = 0;
  for (const row of epShots) {
    if (row.id === sourceRow.id) continue;
    let sheet: ShotPerformanceSheet | null = null;
    if (row.performance_sheet_json) {
      try {
        sheet = JSON.parse(row.performance_sheet_json) as ShotPerformanceSheet;
      } catch {
        sheet = null;
      }
    }
    const cont = parseContinuityPlanColumn(row.continuity_plan_json) ?? extractContinuityPlanFromSheet(sheet);
    const seam = parseSeamStateColumn(row.seam_state_json) ?? extractSeamStateFromSheet(sheet);

    const explicitMatch = seam?.upstreamSeam?.sourceShotId === sourceRow.id;
    const hasZoneChange = Boolean(cont?.allowedChanges?.some((c) => c.kind === "zone_change"));
    const nextInZoneId = cont?.continuityIn?.locationZoneId ?? null;
    const nextInZoneLabel = cont?.continuityIn?.locationZoneLabel ?? "";
    const crossZone = Boolean(
      hasZoneChange ||
        (sourceOutZoneId && nextInZoneId && sourceOutZoneId !== nextInZoneId) ||
        (sourceOutZoneLabel && nextInZoneLabel && sourceOutZoneLabel !== nextInZoneLabel) ||
        (sourceOutZoneLabel && cont?.continuityIn?.excludedZoneLabels?.includes(sourceOutZoneLabel)),
    );
    const isSameSceneNext =
      row.id === immediateNextId &&
      row.scene_id === sourceRow.scene_id &&
      !crossZone &&
      (row.seam_transition_type === "tail_match" || Boolean(sheet) || Boolean(cont) || Boolean(seam));

    if (!explicitMatch && !isSameSceneNext) continue;

    const nextUpstreamSeam = {
      sourceShotId: sourceRow.id,
      sourceTakeId: seam?.upstreamSeam?.sourceTakeId ?? null,
      sourceTakeVersion: seam?.upstreamSeam?.sourceTakeVersion ?? null,
      sourceTakeSha256: seam?.upstreamSeam?.sourceTakeSha256 ?? null,
      sourceTrimInSec: seam?.upstreamSeam?.sourceTrimInSec,
      sourceTrimOutSec: seam?.upstreamSeam?.sourceTrimOutSec,
      status: "needs_review" as const,
      reason: input.reason,
      updatedAt: input.now,
    };
    const nextSeamState = { ...(seam ?? {}), upstreamSeam: nextUpstreamSeam };
    const nextSheet: ShotPerformanceSheet = sheet
      ? { ...sheet, upstreamSeam: nextUpstreamSeam }
      : {
          intent: row.visual_prompt.trim() || row.title,
          openingState: "",
          beats: [{ order: 1, timeRange: `0.0-${Number(row.duration_sec || 3).toFixed(1)}s`, action: row.visual_prompt.trim() || row.title }],
          keepConstraints: [],
          endingState: "",
          upstreamSeam: nextUpstreamSeam,
          sourceMode: "offline_draft",
          providerSummary: "上游镜头换版触发接缝待复核",
          dependencyDigest: "",
          updatedAt: input.now,
        };

    db.run(
      `UPDATE shots SET performance_sheet_json = ?, seam_state_json = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify(nextSheet),
      JSON.stringify(nextSeamState),
      input.now,
      row.id,
    );
    markedCount += 1;
  }

  return markedCount;
}
