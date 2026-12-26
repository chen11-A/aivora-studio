import { dirname } from "node:path";
import { reviewContext } from "../../shared/candidate-review-context";
import { hasRepair } from "../../shared/repair-triage";
import { isRestrictedRetake } from "../../shared/retake-credit";
import { retakeReleaseIssue } from "../../shared/retake-release";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { readCandidateVideoReviews } from "./candidate-video-reviews";
import { attachInkProtections } from "./ink-protection";
import { readShotByIdFromDb, rowToTake } from "./project-reader";
import type { SqliteDriver } from "./sqlite-driver";

// Reimport must not strip a restricted edit's source and review binding.
export function guardRetakeImport(db: SqliteDriver, sha: string) {
  const matches = db.all<{ providerInfo: string; promptSnapshot: string }>(
    `SELECT provider_info AS providerInfo, prompt_snapshot AS promptSnapshot FROM takes
       WHERE kind='video' AND media_sha256=? COLLATE NOCASE UNION ALL
     SELECT provider_info, prompt_snapshot FROM archived_takes WHERE kind='video' AND media_sha256=? COLLATE NOCASE`,
    sha, sha,
  );
  if (matches.some(row => isRestrictedRetake({ ...row, kind: "video" })))
    throw Error("此视频含另批片段，请回原镜核对许可并使用原候选，不能作为无来源视频导入。");
}

// Only main-process paths which have already prepared audio in this transaction
// may supply the separate third argument. Never trust a flag spread from IPC.
export function guardRepairAdoption(
  db: SqliteDriver,
  input: { projectId: string; shotId: string; takeId?: string },
  prepared?: "preserved",
) {
  const { projectId, shotId, takeId } = input;
  const reviews = readCandidateVideoReviews(db, projectId, shotId);
  // A missing source can leave no review rows. Its child must still be checked.
  if (!reviews.size && (!takeId || !db.get(
    "SELECT id FROM takes WHERE id=? AND shot_id=? AND provider_info=?", takeId, shotId, "FFmpeg 无损帧级拼接",
  ))) return;
  const shot = readShotByIdFromDb(db, shotId);
  if (!shot) throw new Error("找不到返修镜头，请重新载入。");
  const takes = db.all<Record<string, unknown>>(
    "SELECT * FROM takes WHERE shot_id=? AND kind='video'", shot.id,
  ).map(rowToTake).map(take => ({ ...take, candidateReview: reviews.get(take.id) }));
  const take = takeId ? takes.find(t => t.id === takeId) : undefined;
  if (take && isRestrictedRetake(take)) {
    attachInkProtections(db, takes);
    const issue = retakeReleaseIssue(projectId, shot, takes, take,
      media => hashConfinedFile(dirname(db.path), media.mediaPath) === media.mediaSha256?.toLowerCase());
    if (issue) throw Error(issue);
  }
  const verdict = takeId && reviews.get(takeId)?.verdict;
  if (verdict) {
    if (!take || verdict.stamp !== reviewContext({ projectId, shot, take }).stamp)
      throw new Error("该版审片依据已变化，请先在 A/B 对比篮按当前要求重新审片。");
  }
  if (hasRepair(projectId, shot, takes) && (prepared !== "preserved" ||
      shot.nativeAudioEnabled !== false || (!shot.preservedNativeAudio && !shot.selectedSpeechTakeId))) {
    throw new Error("本镜返修锁定原声和剪点。请先导入候选，再从 A/B 对比篮保声采用。");
  }
}
