import { isEpisodeFrozen } from "../../shared/rework-impact";
import { assertShotUnlocked } from "./shot-lock-ops";
import { assertCandidateReviewAllowsSelection } from "./candidate-video-reviews";
import { checkSelectionRestore, TakeSelectionSnapshotSchema, takeSelectionSnapshot, type TakeSelectionSnapshot } from "../../shared/take-selection-history";
import { assertStoredTakeCoverage } from "./assert-take-coverage";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { readShotByIdFromDb } from "./project-reader";
import type { ProjectStore } from "./project-store";
import { markDependentDownstreamSeamsNeedsReview } from "./upstream-seam-invalidation";

/** Restore one video choice and its audio source atomically, without overwriting later edits. */
export function restoreVideoSelectionSnapshot(projects: ProjectStore, input: { projectId: string; shotId: string; expected: TakeSelectionSnapshot; target: TakeSelectionSnapshot }) {
  const expected = TakeSelectionSnapshotSchema.parse(input.expected), target = TakeSelectionSnapshotSchema.parse(input.target);
  projects.withProjectDb(input.projectId, (db) => db.transaction(() => {
    assertShotUnlocked(db, input.shotId, "恢复选版");
    const shot = readShotByIdFromDb(db, input.shotId);
    const workspace = projects.openProject(input.projectId);
    if (shot && isEpisodeFrozen(workspace, shot.episodeId)) throw new Error("冻结分集不可撤销选版。");
    if (!shot || JSON.stringify(takeSelectionSnapshot(shot)) !== JSON.stringify(expected)) throw new Error("镜头画面或声音已被修改，无法安全撤销；请先检查当前版本。");
    const repair = checkSelectionRestore(workspace, shot, target,
      media => hashConfinedFile(workspace.dirPath, media.mediaPath) === media.mediaSha256?.toLowerCase());
    if (repair) {
      assertStoredTakeCoverage(db, shot.id, repair.video.mediaPath, repair.video.durationSec);
      for (const media of [repair.video, repair.speech, repair.source]) {
        if (media && (!media.mediaSha256 || hashConfinedFile(workspace.dirPath, media.mediaPath) !== media.mediaSha256.toLowerCase()))
          throw new Error("返修画面或声音文件已变化，无法恢复选版。");
      }
    }
    for (const [kind, id] of [["video", target.selectedVideoTakeId], ["speech", target.selectedSpeechTakeId]] as const) {
      if (id && !db.get<{ id: string }>("SELECT id FROM takes WHERE id = ? AND shot_id = ? AND kind = ? AND rejected = 0", id, input.shotId, kind)) throw new Error("原画面或配音版本已不存在或已被拒绝，无法安全恢复。");
      if (kind === "video" && id) assertCandidateReviewAllowsSelection(db, input.shotId, id);
      db.run("UPDATE takes SET is_selected = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE shot_id = ? AND kind = ?", id, input.shotId, kind);
    }
    const now = new Date().toISOString();
    db.run("UPDATE shots SET selected_video_take_id = ?, selected_speech_take_id = ?, native_audio_enabled = ?, preserved_native_audio_json = ?, duration_sec = ?, trim_in_sec = ?, trim_out_sec = ?, playback_rate = ?, freeze_tail_sec = ?, updated_at = ? WHERE id = ?", target.selectedVideoTakeId, target.selectedSpeechTakeId, target.nativeAudioEnabled ? 1 : 0, target.preservedNativeAudio ? JSON.stringify(target.preservedNativeAudio) : null, target.durationSec, target.trimInSec, target.trimOutSec, target.playbackRate, target.freezeTailSec, now, input.shotId);
    markDependentDownstreamSeamsNeedsReview(db, { sourceShotId: input.shotId, reason: "镜头画面及声音版本已恢复，后续接缝待复核", now });
    db.run("UPDATE projects SET updated_at = ? WHERE id = ?", now, input.projectId);
  }));
  return projects.openProject(input.projectId);
}
