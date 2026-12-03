import type { ShotPerformanceSheet } from "../../shared/types/performance-sheet";
import type { SqliteDriver } from "./sqlite-driver";

/**
 * Non-destructive upstream take-switch / trim-change invalidation:
 * When an upstream shot switches its selected take (or trim window), marks ONLY the dependent
 * downstream seam(s) as `needs_review` inside `performance_sheet_json.upstreamSeam`.
 * NEVER overwrites, clears, or mutates any selected take (`selected_image_take_id`,
 * `selected_video_take_id`, `selected_speech_take_id`, or `end_frame_media_path`) on downstream shots.
 */
export function markDependentDownstreamSeamsNeedsReview(
  db: SqliteDriver,
  input: {
    sourceShotId: string;
    reason: string;
    now: string;
  },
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
  }>(
    `SELECT id, episode_id, scene_id, order_index, title, selected_video_take_id, selected_image_take_id, performance_sheet_json
     FROM shots WHERE id = ?`,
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
  const sourceOutZoneId =
    sourceSheet?.continuityOut?.locationZoneId ?? sourceSheet?.continuityIn?.locationZoneId ?? null;
  const sourceOutZoneLabel =
    sourceSheet?.continuityOut?.locationZoneLabel ?? sourceSheet?.continuityIn?.locationZoneLabel ?? "";

  const epShots = db.all<{
    id: string;
    scene_id: string;
    order_index: number;
    title: string;
    visual_prompt: string;
    duration_sec: number;
    seam_transition_type: string | null;
    performance_sheet_json: string | null;
  }>(
    `SELECT id, scene_id, order_index, title, visual_prompt, duration_sec, seam_transition_type, performance_sheet_json
     FROM shots WHERE episode_id = ? ORDER BY order_index ASC, id ASC`,
    sourceRow.episode_id,
  );

  const srcIdx = epShots.findIndex((s) => s.id === sourceRow.id);
  const immediateNextId =
    srcIdx >= 0 && srcIdx + 1 < epShots.length ? epShots[srcIdx + 1]!.id : null;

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

    const explicitMatch = sheet?.upstreamSeam?.sourceShotId === sourceRow.id;
    const hasZoneChange = Boolean(sheet?.allowedChanges?.some((c) => c.kind === "zone_change"));
    const nextInZoneId = sheet?.continuityIn?.locationZoneId ?? null;
    const nextInZoneLabel = sheet?.continuityIn?.locationZoneLabel ?? "";
    const crossZone = Boolean(
      hasZoneChange ||
        (sourceOutZoneId && nextInZoneId && sourceOutZoneId !== nextInZoneId) ||
        (sourceOutZoneLabel && nextInZoneLabel && sourceOutZoneLabel !== nextInZoneLabel) ||
        (sourceOutZoneLabel && sheet?.continuityIn?.excludedZoneLabels?.includes(sourceOutZoneLabel)),
    );
    const isSameSceneNext =
      row.id === immediateNextId &&
      row.scene_id === sourceRow.scene_id &&
      !crossZone &&
      (row.seam_transition_type === "tail_match" || Boolean(sheet));

    if (!explicitMatch && !isSameSceneNext) continue;

    // Preserve existing selected takes/assets untouched; ONLY mark seam status as needs_review!
    const nextSheet: ShotPerformanceSheet = sheet
      ? {
          ...sheet,
          upstreamSeam: {
            sourceShotId: sourceRow.id,
            sourceTakeId: sheet.upstreamSeam?.sourceTakeId ?? null,
            sourceTakeVersion: sheet.upstreamSeam?.sourceTakeVersion ?? null,
            sourceTakeSha256: sheet.upstreamSeam?.sourceTakeSha256 ?? null,
            sourceTrimInSec: sheet.upstreamSeam?.sourceTrimInSec,
            sourceTrimOutSec: sheet.upstreamSeam?.sourceTrimOutSec,
            status: "needs_review",
            reason: input.reason,
            updatedAt: input.now,
          },
        }
      : {
          intent: row.visual_prompt.trim() || row.title,
          openingState: "",
          beats: [
            {
              order: 1,
              timeRange: `0.0-${Number(row.duration_sec || 3).toFixed(1)}s`,
              action: row.visual_prompt.trim() || row.title,
            },
          ],
          keepConstraints: [],
          endingState: "",
          upstreamSeam: {
            sourceShotId: sourceRow.id,
            sourceTakeId: null,
            status: "needs_review",
            reason: input.reason,
            updatedAt: input.now,
          },
          sourceMode: "offline_draft",
          providerSummary: "上游镜头换版触发接缝待复核",
          dependencyDigest: "",
          updatedAt: input.now,
        };

    db.run(
      `UPDATE shots SET performance_sheet_json = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify(nextSheet),
      input.now,
      row.id,
    );
    markedCount += 1;
  }

  return markedCount;
}
