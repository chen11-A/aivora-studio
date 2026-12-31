import { createHash } from "node:crypto";
import type { ProjectSnapshot } from "../core";
import { canonicalJson } from "../core/json";
import { currentAssetCandidates, currentDirectorProposal, plannedReferenceIds } from "../film";
import { selectShotReferenceCandidates } from "../film/shot-references";
import type { ProductionJob, ShotJobRequest } from "./types";

export type BatchReview = {
  projectId: string;
  revision: number;
  digest: string;
  jobs: ShotJobRequest[];
  funding: "unverified" | "tier1_zero_paid" | "tier2_isolated_grant";
  canDispatch: boolean;
  estimatedCeilingMicrosUsd?: number;
  reason?: string;
  expiresAt?: number;
  routeLabel?: string;
  paid?: boolean;
  nonce?: string;
  sampleDigest?: string;
  samples?: string[];
  entries?: Array<{ shotId:string; prompt:string; seconds:number; mode:string; inputs:string[]; inputCost:number; ceiling:number; hash:string }>;
};
const digest = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");

/** Desktop and BYOA share a deterministic read-only review. IDs in this review
 * are not queue IDs, provider receipts, price estimates, or spend approvals. */
export function prepareBatchReview<T>(snapshot: ProjectSnapshot<T>, shotIds: readonly string[]): BatchReview {
  const proposal = currentDirectorProposal(snapshot.film), outline = snapshot.film.outline;
  if (!proposal || !outline || !snapshot.production.activeEpisodeId) throw new Error("请先采用当前分集导演计划。");
  const ids = new Set(shotIds);
  if (!ids.size || ids.size !== shotIds.length) throw new Error("请选择有效、无重复的镜头。");
  const references = currentAssetCandidates(snapshot.film);
  const locked = new Set(snapshot.production.takeSelections.filter(s=>s.locked).map(s=>s.shotId));
  const episodes = new Map(snapshot.scenes.map(s=>[s.id,s.episodeId]));
  const jobs = proposal.shots.filter(shot => ids.has(shot.id)).map(shot => {
    if (locked.has(shot.id)) throw new Error("批次包含已锁定镜头。");
    if (episodes.get(shot.sceneId) !== snapshot.production.activeEpisodeId) throw new Error("批次包含其他分集镜头。");
    const planned = plannedReferenceIds(proposal, shot.id);
    if (planned?.some(id => !references.some(candidate => candidate.id === id))) {
      throw Error("计划选中的参考版本已变化，请重新审查；不会自动替换参考。");
    }
    const chosen = planned
      ? [...planned]
      : shot.variantOverrides
        ? selectShotReferenceCandidates(snapshot.film, shot).map(candidate => candidate.id)
        : references.filter(candidate => shot.referenceEntityIds.includes(candidate.entityId)).map(candidate => candidate.id);
    const basis = { shotId: shot.id, scriptRevision: snapshot.film.scriptRevision, outlineId: outline.id,
      proposalId: proposal.id, referenceCandidateIds: chosen };
    const id = `review-${digest({ projectId: snapshot.project.id, revision: snapshot.revision, basis })}`;
    return { id, ...basis };
  });
  if (jobs.length !== ids.size) throw new Error("镜头已失效。");
  const basis = { projectId: snapshot.project.id, revision: snapshot.revision, jobs };
  return { ...basis, digest: digest(basis), funding: "unverified", canDispatch: false };
}

/** Local durable workflow status, not provider/billing status. Even a queued
 * record without a receipt is not proof that no operation was sent: this
 * process lacks a trusted app-global ledger and cancellation authority. */
export function projectJobStatus(job: ProductionJob) {
  return { id: job.id, shotId: job.shotId, status: job.status, takeId: job.takeId,
    providerReceiptPresent: job.providerReceiptId !== undefined,
    providerStatus: "unverified", funding: "unverified", canCancel: false,
    cancellationReason: "ledger_authority_unavailable" };
}
