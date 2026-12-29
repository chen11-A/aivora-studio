import { repeatedRepair } from "../../shared/repair-triage";
import { readCandidateVideoReviews } from "../storage/candidate-video-reviews";
import { readShotByIdFromDb, rowToTake } from "../storage/project-reader";
import { createHash } from "node:crypto";
import type { GenerationPlan } from "../../shared/types/jobs";
import type { SqliteDriver } from "../storage/sqlite-driver";
import type { LockedProviderSnapshot } from "./job-persistence";

// Keep the original input hash for approval, drift and billing. Only the local
// review stamp is excluded here; the compiled beats and all media remain bound.
export function videoRequestKey(plan: GenerationPlan): string | null {
  if (plan.kind !== "video" || !plan.lockedInput || plan.lockedInput.seamContinuationOverride ||
      plan.assetId || !plan.providerSnapshotJson) return null;
  const provider = JSON.parse(plan.providerSnapshotJson) as LockedProviderSnapshot;
  const input = { ...plan.lockedInput };
  delete input.performanceSheetDigest;
  return createHash("sha256").update(JSON.stringify([
    "shot-video-v1", plan.projectId, plan.shotId, provider.source, provider.sourceId,
    provider.baseUrl, provider.protocol, provider.modelId, provider.requestSnapshot?.sentReferenceItems, input,
  ])).digest("hex");
}

export function priorVideoRequest(db: SqliteDriver, plan: GenerationPlan, key: string) {
  const rows = db.all<{id:string; status:string; input_sha256:string; provider_snapshot:string; hold:number}>(
    `SELECT j.id,j.status,j.input_sha256,j.provider_snapshot,
      EXISTS(SELECT 1 FROM budget_ledger b WHERE b.project_id=j.project_id AND b.job_id=j.id
        AND b.status IN ('reserved','unknown_hold')) AS hold
     FROM jobs j WHERE j.project_id=? AND j.shot_id=? AND j.kind='video'
     ORDER BY j.created_at DESC,j.rowid DESC`, plan.projectId, plan.shotId);
  let succeeded: string | undefined;
  for (const row of rows) {
    let previousKey: string | undefined;
    try { previousKey = JSON.parse(row.provider_snapshot)?.videoRequestKey; } catch { /* legacy */ }
    const exact = row.input_sha256 === plan.inputSha256;
    if (previousKey !== key && !exact) continue;
    if (row.hold || row.status === "unknown" || row.status === "running") {
      return { blocked: "相同视频请求仍在运行或费用待核实，请先到任务抽屉查单。", succeeded: undefined };
    }
    if (row.status === "succeeded" && (!previousKey || previousKey === key)) succeeded ??= row.id;
  }
  const reviews = readCandidateVideoReviews(db, plan.projectId, plan.shotId);
  if (reviews.size >= 2) {
    const shot = readShotByIdFromDb(db, plan.shotId);
    if (shot) {
      const takes = db.all<Record<string, unknown>>(
        "SELECT * FROM takes WHERE shot_id=? AND kind='video'", shot.id,
      ).map(rowToTake).map(take => ({ ...take, candidateReview: reviews.get(take.id) }));
      const blocked = repeatedRepair(plan.projectId, shot, takes);
      if (blocked) return { blocked, succeeded: undefined };
    }
  }
  return { blocked: null, succeeded };
}

export function checkVideoRepeat(
  db: SqliteDriver, plan: GenerationPlan, key: string, batch: boolean, approvedJobId?: string,
): void {
  const previous = priorVideoRequest(db, plan, key);
  if (previous.blocked) throw new Error(previous.blocked);
  if (batch ? !!previous.succeeded : previous.succeeded !== plan.priorSucceededJobId || previous.succeeded !== approvedJobId) {
    throw new Error("相同视频请求已有成功记录或历史已变化。请重新查看候选，确需再生成时单独确认费用。");
  }
}
