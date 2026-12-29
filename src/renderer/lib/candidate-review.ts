import type { ProjectWorkspace, Shot, Take } from "@shared/types/domain";
import type { AivoraDesktopApi } from "@shared/ipc-contract";
import { legacyFailureMatches, REVIEW_BLOCKED } from "@shared/candidate-review-context";
import {
  CandidateVerdictSchema, type CandidateVerdict, type CandidateVideoReview, type SaveCandidateReview,
} from "@shared/types/candidate-video-review";
export { REVIEW_BLOCKED };
export type Verdict = CandidateVerdict;
export type Target = { projectId: string; shot: Shot; take: Take };

export function candidateReviewKey({ projectId, shot, take }: Target) {
  return "aivora.candidate.v1:" + JSON.stringify([projectId, shot.episodeId, shot.id, take.id]);
}

function localFailure(target: Target) {
  try {
    const raw = localStorage.getItem(candidateReviewKey(target));
    if (!raw) return null;
    const record = CandidateVerdictSchema.parse(JSON.parse(raw));
    return legacyFailureMatches(target.take, record) ? record : null;
  } catch { return null; }
}

export function projectReview({ projectId, shot, take }: Target) {
  const record = take.candidateReview;
  return record?.projectId === projectId && record.episodeId === shot.episodeId &&
    record.shotId === shot.id && take.shotId === shot.id && record.takeId === take.id &&
    record.mediaSha256 === take.mediaSha256 ? record : null;
}

export function storedVerdict(target: Target) {
  return projectReview(target)?.verdict ?? localFailure(target);
}

export function failedReview(target: Target) {
  // Updating the plan does not repair the existing video bytes.
  return projectReview(target)?.blocked || (storedVerdict(target)?.marks.includes("fail") ?? false);
}

// Only replace reviews for the reviewed media. Never apply a stale whole
// workspace over an edit, a re-open, or a later verdict.
export function mergeCandidateReviews(
  ws: ProjectWorkspace, input: SaveCandidateReview, reviews: CandidateVideoReview[],
) {
  const current = reviews.find(r => r.takeId === input.takeId);
  if (!current || current.projectId !== ws.project.id || current.revision <= input.expectedRevision) return ws;
  const byTake = new Map(reviews.map(r => [r.takeId, r]));
  return { ...ws, takes: ws.takes.map(t => {
    if (t.shotId !== input.shotId || t.kind !== "video" ||
        t.mediaSha256?.toLowerCase() !== input.mediaSha256.toLowerCase() ||
        (t.candidateReview?.revision ?? 0) > current.revision) return t;
    return { ...t, candidateReview: byTake.get(t.id) };
  }) };
}

export async function migrateLocalFailures(
  ws: ProjectWorkspace, client: Pick<AivoraDesktopApi, "saveCandidateReview">, active: () => boolean,
) {
  let workspace = ws, incomplete = false;
  if (!ws.readOnlyReason) {
    const shots = new Map(ws.shots.map(shot => [shot.id, shot]));
    for (const original of ws.takes) {
      if (!active()) break;
      if (original.kind !== "video" || original.rejected || original.candidateReview?.verdict) continue;
      const shot = shots.get(original.shotId);
      if (!shot) continue;
      const target = { projectId: ws.project.id, shot, take: original };
      const old = localFailure(target);
      if (!old || !original.mediaSha256) continue;
      const current = workspace.takes.find(t => t.id === original.id);
      const input: SaveCandidateReview = {
        projectId: ws.project.id, episodeId: shot.episodeId, shotId: shot.id, takeId: original.id,
        mediaSha256: original.mediaSha256, expectedRevision: current?.candidateReview?.revision ?? 0,
        legacyFailedAt: old.checkedAt, stamp: old.stamp, marks: old.marks, note: old.note, screening: old.screening,
      };
      try { workspace = mergeCandidateReviews(workspace, input, await client.saveCandidateReview(input)); }
      catch { incomplete = true; } // The v1 record stays available here for retries.
    }
  }
  return { workspace, incomplete };
}

// Always check the destination, not the outgoing video. A failed version can still be replaced.
export function assertVideoAdoption(ws: ProjectWorkspace | null, projectId: string, shotId: string, takeId: string) {
  if (!ws || projectId !== ws.project.id) throw new Error("作品已切换，请重新选择视频。");
  const shot = ws.shots.find(s => s.id === shotId);
  const take = ws.takes.find(t => t.id === takeId && t.shotId === shotId && t.kind === "video" && !t.rejected);
  if (!shot || !take) throw new Error("视频已失效，请重新选择。");
  if (failedReview({ projectId, shot, take })) throw new Error(REVIEW_BLOCKED);
}
