import { resolveShotTrimWindow } from "./media-selection";
import type { Shot, Take } from "./types/domain";
import type { CandidateVerdict } from "./types/candidate-video-review";

export const REVIEW_BLOCKED = "此版需返修，请先在 A/B 对比篮重新审片。";

export type ReviewTarget = {
  projectId: string;
  shot: Shot;
  take: Pick<Take, "id" | "mediaSha256" | "mediaPath" | "createdAt">;
};

export function reviewContext({ projectId, shot, take }: ReviewTarget) {
  const beats = shot.performanceSheet?.beats.length ? shot.performanceSheet.beats
    : [{ timeRange: "", action: shot.visualPrompt || "核对本镜动作和衔接" }];
  const stamp = JSON.stringify([take.mediaSha256, take.mediaPath, take.createdAt, shot.visualPrompt,
    shot.selectedImageTakeId, resolveShotTrimWindow(shot), beats,
    projectId, shot.episodeId, shot.id, take.id, shot.trimInSec, shot.trimOutSec, shot.durationSec,
    shot.playbackRate ?? 1, shot.freezeTailSec ?? 0]);
  return { stamp, beats };
}

// v1 had no project-side evidence. Keep exact, identified failures as historical
// notes, even after edits. Never infer an approval from a local cache.
export function legacyFailureMatches(take: ReviewTarget["take"], record: CandidateVerdict) {
  if (!record.marks.includes("fail") || !record.note.trim() || !take.createdAt ||
      !take.mediaSha256 || !/^[a-f0-9]{64}$/i.test(take.mediaSha256)) return false;
  try {
    const values: unknown = JSON.parse(record.stamp);
    return Array.isArray(values) && values.length === 7 && values[0] === take.mediaSha256 &&
      values[1] === take.mediaPath && values[2] === take.createdAt &&
      Array.isArray(values[6]) && values[6].length === record.marks.length;
  } catch { return false; }
}
