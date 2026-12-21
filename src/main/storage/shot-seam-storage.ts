import {
  AllowedContinuityChangeSchema,
  SeamVisualReviewSchema,
  ShotContinuitySnapshotSchema,
  UpstreamSeamRefSchema,
} from "../../shared/types/continuity";
import { SeamContinuationCandidateSchema } from "../../shared/types/seam-continuation";
import {
  extractContinuityPlanFromSheet,
  extractSeamStateFromSheet,
  isSyntheticMetadataOnlyPerformanceSheet,
} from "../../shared/shot-seam-helpers";
import type { ShotPerformanceSheet } from "../../shared/types/performance-sheet";
import {
  ShotAudioModeSchema,
  ShotVisualQcReportSchema,
  type ShotAudioMode,
  type ShotContinuityPlan,
  type ShotSeamState,
} from "../../shared/types/v3-production";
import type { SqliteDriver } from "./sqlite-driver";

export function parseContinuityPlanColumn(raw: unknown): ShotContinuityPlan | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(String(raw)) as Record<string, unknown>;
    if (!obj || typeof obj !== "object") return null;
    const cIn = obj.continuityIn ? ShotContinuitySnapshotSchema.safeParse(obj.continuityIn) : null;
    const cOut = obj.continuityOut ? ShotContinuitySnapshotSchema.safeParse(obj.continuityOut) : null;
    const changes = Array.isArray(obj.allowedChanges)
      ? obj.allowedChanges
          .map((x) => AllowedContinuityChangeSchema.safeParse(x))
          .filter((r) => r.success)
          .map((r) => r.data)
      : undefined;
    const out: ShotContinuityPlan = {
      ...(cIn?.success ? { continuityIn: cIn.data } : {}),
      ...(cOut?.success ? { continuityOut: cOut.data } : {}),
      ...(changes && changes.length > 0 ? { allowedChanges: changes } : {}),
    };
    return out.continuityIn || out.continuityOut || (out.allowedChanges?.length ?? 0) > 0 ? out : null;
  } catch {
    return null;
  }
}

export function parseSeamStateColumn(raw: unknown): ShotSeamState | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(String(raw)) as Record<string, unknown>;
    if (!obj || typeof obj !== "object") return null;
    const up = obj.upstreamSeam ? UpstreamSeamRefSchema.safeParse(obj.upstreamSeam) : null;
    const rev = obj.seamVisualReview ? SeamVisualReviewSchema.safeParse(obj.seamVisualReview) : null;
    const cands = Array.isArray(obj.seamContinuations)
      ? obj.seamContinuations
          .map((x) => SeamContinuationCandidateSchema.safeParse(x))
          .filter((r) => r.success)
          .map((r) => r.data)
      : undefined;
    const qc = obj.visualQcReport ? ShotVisualQcReportSchema.safeParse(obj.visualQcReport) : null;
    const out: ShotSeamState = {
      ...(up?.success ? { upstreamSeam: up.data } : obj.upstreamSeam === null ? { upstreamSeam: null } : {}),
      ...(rev?.success ? { seamVisualReview: rev.data } : obj.seamVisualReview === null ? { seamVisualReview: null } : {}),
      ...(cands && cands.length > 0 ? { seamContinuations: cands } : {}),
      ...(qc?.success ? { visualQcReport: qc.data } : {}),
    };
    return out.upstreamSeam !== undefined ||
      out.seamVisualReview !== undefined ||
      (out.seamContinuations?.length ?? 0) > 0 ||
      out.visualQcReport !== undefined
      ? out
      : null;
  } catch {
    return null;
  }
}

export function parseShotAudioModeColumn(raw: unknown): ShotAudioMode | undefined {
  if (!raw) return undefined;
  const parsed = ShotAudioModeSchema.safeParse(String(raw));
  return parsed.success ? parsed.data : undefined;
}

/**
 * Reconciles decoupled `continuity_plan_json` & `seam_state_json` with `performance_sheet_json`.
 * - If raw SQL explicitly cleared `performance_sheet_json = NULL` and no decoupled columns exist,
 *   everything resolves cleanly to `null`.
 * - If decoupled `continuityPlan` / `seamState` exist alongside a real `performanceSheet`,
 *   overlays them onto `performanceSheet` so legacy `shot.performanceSheet?.upstreamSeam` readers stay in sync.
 * - If `performance_sheet_json` is a synthetic metadata-only shell (`dependencyDigest === ""`),
 *   strips `performanceSheet` to `null` (eliminating false "表演单·待复核" warnings) while keeping
 *   `continuityPlan` & `seamState` intact!
 */
export function reconcileReadShotSeamAndSheet(
  row: Record<string, unknown>,
  rawSheet: ShotPerformanceSheet | null | undefined,
): {
  performanceSheet: ShotPerformanceSheet | null;
  continuityPlan: ShotContinuityPlan | null;
  seamState: ShotSeamState | null;
  audioMode?: ShotAudioMode;
} {
  const colContinuity = parseContinuityPlanColumn(row.continuity_plan_json);
  const colSeam = parseSeamStateColumn(row.seam_state_json);
  const sheetContinuity = extractContinuityPlanFromSheet(rawSheet);
  const sheetSeam = extractSeamStateFromSheet(rawSheet);

  const continuityPlan: ShotContinuityPlan | null =
    sheetContinuity || colContinuity
      ? { ...(colContinuity ?? {}), ...(sheetContinuity ?? {}) }
      : null;
  const seamState: ShotSeamState | null =
    sheetSeam || colSeam
      ? { ...(colSeam ?? {}), ...(sheetSeam ?? {}) }
      : null;

  const performanceSheet: ShotPerformanceSheet | null = rawSheet
    ? {
        ...rawSheet,
        ...(continuityPlan?.continuityIn !== undefined ? { continuityIn: continuityPlan.continuityIn } : {}),
        ...(continuityPlan?.continuityOut !== undefined ? { continuityOut: continuityPlan.continuityOut } : {}),
        ...(continuityPlan?.allowedChanges !== undefined ? { allowedChanges: continuityPlan.allowedChanges } : {}),
        ...(seamState?.upstreamSeam !== undefined ? { upstreamSeam: seamState.upstreamSeam } : {}),
        ...(seamState?.seamVisualReview !== undefined ? { seamVisualReview: seamState.seamVisualReview } : {}),
        ...(seamState?.seamContinuations !== undefined ? { seamContinuations: seamState.seamContinuations } : {}),
      }
    : null;

  const audioMode = parseShotAudioModeColumn(row.audio_mode);
  return {
    performanceSheet,
    continuityPlan,
    seamState,
    ...(audioMode ? { audioMode } : {}),
  };
}

/**
 * Computes next persisted values for `performance_sheet_json`, `continuity_plan_json`, `seam_state_json`, and `audio_mode`
 * during `updateShotInDb`. Regenerating or clearing `performanceSheet` NEVER wipes decoupled `continuityPlan` or `seamState`!
 */
export function resolvePersistedShotSeamColumns(params: {
  row: Record<string, unknown>;
  inputPerformanceSheet: ShotPerformanceSheet | null | undefined;
  inputContinuityPlan: ShotContinuityPlan | null | undefined;
  inputSeamState: ShotSeamState | null | undefined;
  inputAudioMode: ShotAudioMode | undefined;
}): {
  performanceSheetJson: string | null;
  continuityPlanJson: string | null;
  seamStateJson: string | null;
  audioMode: string | null;
} {
  let prevSheet: ShotPerformanceSheet | null = null;
  if (params.row.performance_sheet_json) {
    try {
      prevSheet = JSON.parse(String(params.row.performance_sheet_json)) as ShotPerformanceSheet;
    } catch {
      prevSheet = null;
    }
  }
  const prevCont =
    parseContinuityPlanColumn(params.row.continuity_plan_json) ??
    extractContinuityPlanFromSheet(prevSheet);
  const prevSeam =
    parseSeamStateColumn(params.row.seam_state_json) ??
    extractSeamStateFromSheet(prevSheet);

  const incomingSheetCont =
    params.inputPerformanceSheet !== undefined && params.inputPerformanceSheet !== null
      ? extractContinuityPlanFromSheet(params.inputPerformanceSheet)
      : null;
  const incomingSheetSeam =
    params.inputPerformanceSheet !== undefined && params.inputPerformanceSheet !== null
      ? extractSeamStateFromSheet(params.inputPerformanceSheet)
      : null;

  const nextCont: ShotContinuityPlan | null =
    params.inputContinuityPlan !== undefined
      ? params.inputContinuityPlan
      : incomingSheetCont
        ? { ...(prevCont ?? {}), ...incomingSheetCont }
        : prevCont;

  const nextSeam: ShotSeamState | null =
    params.inputSeamState !== undefined
      ? params.inputSeamState
      : incomingSheetSeam
        ? { ...(prevSeam ?? {}), ...incomingSheetSeam }
        : prevSeam;

  const targetSheet =
    params.inputPerformanceSheet !== undefined ? params.inputPerformanceSheet : prevSheet;
  const mergedSheet: ShotPerformanceSheet | null = targetSheet
    ? {
        ...targetSheet,
        ...(nextCont?.continuityIn !== undefined ? { continuityIn: nextCont.continuityIn } : {}),
        ...(nextCont?.continuityOut !== undefined ? { continuityOut: nextCont.continuityOut } : {}),
        ...(nextCont?.allowedChanges !== undefined ? { allowedChanges: nextCont.allowedChanges } : {}),
        ...(nextSeam?.upstreamSeam !== undefined ? { upstreamSeam: nextSeam.upstreamSeam } : {}),
        ...(nextSeam?.seamVisualReview !== undefined ? { seamVisualReview: nextSeam.seamVisualReview } : {}),
        ...(nextSeam?.seamContinuations !== undefined ? { seamContinuations: nextSeam.seamContinuations } : {}),
      }
    : null;

  const nextAudioMode =
    params.inputAudioMode !== undefined
      ? params.inputAudioMode
      : ((params.row.audio_mode as string | null) ?? null);

  return {
    performanceSheetJson: mergedSheet ? JSON.stringify(mergedSheet) : null,
    continuityPlanJson: nextCont ? JSON.stringify(nextCont) : null,
    seamStateJson: nextSeam ? JSON.stringify(nextSeam) : null,
    audioMode: nextAudioMode,
  };
}

/** Idempotent backfill run on opening legacy projects: splits continuity & seam fields into decoupled columns. */
export function backfillDecoupledShotSeamColumns(db: SqliteDriver): void {
  const rows = db.all<{
    id: string;
    performance_sheet_json: string | null;
    continuity_plan_json: string | null;
    seam_state_json: string | null;
  }>(
    `SELECT id, performance_sheet_json, continuity_plan_json, seam_state_json
     FROM shots WHERE performance_sheet_json IS NOT NULL`,
  );
  for (const row of rows) {
    if (!row.performance_sheet_json) continue;
    let sheet: ShotPerformanceSheet | null = null;
    try {
      sheet = JSON.parse(row.performance_sheet_json) as ShotPerformanceSheet;
    } catch {
      continue;
    }
    const cont = parseContinuityPlanColumn(row.continuity_plan_json) ?? extractContinuityPlanFromSheet(sheet);
    const seam = parseSeamStateColumn(row.seam_state_json) ?? extractSeamStateFromSheet(sheet);
    const stripSynthetic = isSyntheticMetadataOnlyPerformanceSheet(sheet);
    if (cont || seam || stripSynthetic) {
      db.run(
        `UPDATE shots SET performance_sheet_json = ?, continuity_plan_json = ?, seam_state_json = ? WHERE id = ?`,
        stripSynthetic ? null : row.performance_sheet_json,
        cont ? JSON.stringify(cont) : row.continuity_plan_json,
        seam ? JSON.stringify(seam) : row.seam_state_json,
        row.id,
      );
    }
  }
}

export function parseTakeMetaFields(r: Record<string, unknown>): {
  jobId?: string | null;
  rating?: number;
  favorite?: boolean;
  rejected?: boolean;
  hasAudio?: boolean | null;
  width?: number | null;
  height?: number | null;
} {
  return {
    ...(r.job_id ? { jobId: String(r.job_id) } : {}),
    ...(r.rating !== undefined && r.rating !== null ? { rating: Math.max(0, Math.min(5, Number(r.rating) || 0)) } : {}),
    ...(r.favorite !== undefined && r.favorite !== null ? { favorite: Number(r.favorite) === 1 } : {}),
    ...(r.rejected !== undefined && r.rejected !== null ? { rejected: Number(r.rejected) === 1 } : {}),
    ...(r.has_audio !== undefined && r.has_audio !== null ? { hasAudio: Number(r.has_audio) === 1 } : {}),
    ...(r.width ? { width: Number(r.width) } : {}),
    ...(r.height ? { height: Number(r.height) } : {}),
  };
}
