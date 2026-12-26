import type { ProjectWorkspace, Shot, Take } from "@shared/types/domain";
import { z } from "zod";

export const verdict = z.object({
  stamp: z.string(), marks: z.array(z.enum(["pass", "fail"])), note: z.string(),
  checkedAt: z.string(), screening: z.string(),
});
export type Verdict = z.infer<typeof verdict>;
export type Target = { projectId: string; shot: Shot; take: Take };

export function candidateReviewKey({ projectId, shot, take }: Target) {
  return "aivora.candidate.v1:" + JSON.stringify([projectId, shot.episodeId, shot.id, take.id]);
}

export function storedVerdict(target: Target) {
  try {
    const record = verdict.parse(JSON.parse(localStorage.getItem(candidateReviewKey(target)) ?? "null"));
    const [sha, path, created] = JSON.parse(record.stamp);
    const take = target.take;
    return sha === (take.mediaSha256 ?? null) && path === take.mediaPath && created === (take.createdAt ?? null) ? record : null;
  } catch { return null; }
}

export function failedReview(target: Target) {
  // Updating the plan does not repair the existing video bytes.
  return storedVerdict(target)?.marks.includes("fail") ?? false;
}

export const REVIEW_BLOCKED = "此版需返修，请先在 A/B 对比篮重新审片。";

// Always check the destination, not the outgoing video. A failed version can still be replaced.
export function assertVideoAdoption(ws: ProjectWorkspace | null, projectId: string, shotId: string, takeId: string) {
  if (!ws || projectId !== ws.project.id) throw new Error("作品已切换，请重新选择视频。");
  const shot = ws.shots.find(s => s.id === shotId);
  const take = ws.takes.find(t => t.id === takeId && t.shotId === shotId && t.kind === "video" && !t.rejected);
  if (!shot || !take) throw new Error("视频已失效，请重新选择。");
  if (failedReview({ projectId, shot, take })) throw new Error(REVIEW_BLOCKED);
}
