import type { Shot } from "./types/domain";
import type { ShotPerformanceSheet } from "./types/performance-sheet";
import type { ShotContinuityPlan, ShotSeamState } from "./types/v3-production";

const STUB_PROVIDER_RE = /(连戏快照|尾帧继承|接缝|拆镜连戏|metadata|stub)/i;

/**
 * Detects synthetic placeholder `ShotPerformanceSheet` shells previously created solely
 * to carry `continuityIn/Out` or `upstreamSeam/seamVisualReview` when no real acting beats
 * had been authored by the user or AI.
 */
export function isSyntheticMetadataOnlyPerformanceSheet(
  sheet: ShotPerformanceSheet | null | undefined,
): boolean {
  if (!sheet) return false;
  if (sheet.sourceMode === "ai") return false;
  if (sheet.dependencyDigest && sheet.dependencyDigest.trim().length > 0) return false;
  if (sheet.providerSummary && STUB_PROVIDER_RE.test(sheet.providerSummary)) return true;
  const beatCount = sheet.beats?.length ?? 0;
  const singlePlaceholderBeat =
    beatCount <= 1 &&
    (!sheet.intent?.trim() || sheet.intent.trim() === (sheet.beats?.[0]?.action ?? "").trim());
  const carriesContinuityOrSeam = Boolean(
    sheet.continuityIn ||
      sheet.continuityOut ||
      (sheet.allowedChanges && sheet.allowedChanges.length > 0) ||
      sheet.upstreamSeam ||
      sheet.seamVisualReview ||
      (sheet.seamContinuations && sheet.seamContinuations.length > 0),
  );
  return singlePlaceholderBeat && carriesContinuityOrSeam && !sheet.providerSummary?.trim();
}

export function extractContinuityPlanFromSheet(
  sheet: ShotPerformanceSheet | null | undefined,
): ShotContinuityPlan | null {
  if (!sheet) return null;
  const hasAny = Boolean(
    sheet.continuityIn ||
      sheet.continuityOut ||
      (sheet.allowedChanges && sheet.allowedChanges.length > 0),
  );
  if (!hasAny) return null;
  return {
    ...(sheet.continuityIn !== undefined ? { continuityIn: sheet.continuityIn } : {}),
    ...(sheet.continuityOut !== undefined ? { continuityOut: sheet.continuityOut } : {}),
    ...(sheet.allowedChanges !== undefined ? { allowedChanges: sheet.allowedChanges } : {}),
  };
}

export function extractSeamStateFromSheet(
  sheet: ShotPerformanceSheet | null | undefined,
): ShotSeamState | null {
  if (!sheet) return null;
  const hasAny = Boolean(
    sheet.upstreamSeam !== undefined ||
      sheet.seamVisualReview !== undefined ||
      (sheet.seamContinuations && sheet.seamContinuations.length > 0),
  );
  if (!hasAny) return null;
  return {
    ...(sheet.upstreamSeam !== undefined ? { upstreamSeam: sheet.upstreamSeam } : {}),
    ...(sheet.seamVisualReview !== undefined ? { seamVisualReview: sheet.seamVisualReview } : {}),
    ...(sheet.seamContinuations !== undefined ? { seamContinuations: sheet.seamContinuations } : {}),
  };
}

/** Authoritative continuity plan reader: prefers decoupled `shot.continuityPlan`, falls back to legacy `performanceSheet`. */
export function resolveShotContinuityPlan(
  shot: Pick<Shot, "continuityPlan" | "performanceSheet"> | null | undefined,
): ShotContinuityPlan | null {
  if (!shot) return null;
  return shot.continuityPlan ?? extractContinuityPlanFromSheet(shot.performanceSheet);
}

/** Authoritative seam state reader: prefers decoupled `shot.seamState`, falls back to legacy `performanceSheet`. */
export function resolveShotSeamState(
  shot: Pick<Shot, "seamState" | "performanceSheet"> | null | undefined,
): ShotSeamState | null {
  if (!shot) return null;
  return shot.seamState ?? extractSeamStateFromSheet(shot.performanceSheet);
}
