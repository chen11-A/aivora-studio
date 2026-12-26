import { reviewContext } from "../../shared/candidate-review-context";
import { hasRepair } from "../../shared/repair-triage";
import { readCandidateVideoReviews } from "./candidate-video-reviews";
import { readShotByIdFromDb, rowToTake } from "./project-reader";
import type { SqliteDriver } from "./sqlite-driver";

// Only main-process paths which have already prepared audio in this transaction
// may supply the separate third argument. Never trust a flag spread from IPC.
export function guardRepairAdoption(
  db: SqliteDriver,
  input: { projectId: string; shotId: string; takeId?: string },
  prepared?: "preserved",
) {
  const { projectId, shotId, takeId } = input;
  const reviews = readCandidateVideoReviews(db, projectId, shotId);
  if (!reviews.size) return;
  const shot = readShotByIdFromDb(db, shotId);
  if (!shot) throw new Error("找不到返修镜头，请重新载入。");
  const takes = db.all<Record<string, unknown>>(
    "SELECT * FROM takes WHERE shot_id=? AND kind='video'", shot.id,
  ).map(rowToTake).map(take => ({ ...take, candidateReview: reviews.get(take.id) }));
  const verdict = takeId && reviews.get(takeId)?.verdict;
  if (verdict) {
    const take = takes.find(t => t.id === takeId);
    if (!take || verdict.stamp !== reviewContext({ projectId, shot, take }).stamp)
      throw new Error("该版审片依据已变化，请先在 A/B 对比篮按当前要求重新审片。");
  }
  if (hasRepair(projectId, shot, takes) && (prepared !== "preserved" ||
      shot.nativeAudioEnabled !== false || (!shot.preservedNativeAudio && !shot.selectedSpeechTakeId))) {
    throw new Error("本镜返修锁定原声和剪点。请先导入候选，再从 A/B 对比篮保声采用。");
  }
}
