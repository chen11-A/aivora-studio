import { hasDynamicPostMotion } from "../../shared/motion-review";
import { readShotMotionReviewFromProjectDir } from "../storage/motion-review-store";
import { verifyMotionReviewMediaIntegrity } from "./motion-review-integrity";
import { resolvePreviewVisualTake } from "../../shared/media-selection";
import {
  makeTimedVisualReview,
  pendingTimedVisualReviews,
  timedVisualEventKey,
  type TimedVisualReviewStamp,
} from "../../shared/timed-visual-review";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { SqliteDriver } from "../storage/sqlite-driver";
import { timedVisualIntegrityIssues } from "./timed-visual-integrity";

export function loadTimedVisualReviewsInDb(
  db: SqliteDriver,
  projectId: string,
): Map<string, TimedVisualReviewStamp> {
  const map = new Map<string, TimedVisualReviewStamp>();
  try {
    const rows = db.all<{
      event_key: string;
      take_id: string;
      media_sha256: string;
      snapshot_json: string;
    }>(
      `SELECT event_key, take_id, media_sha256, snapshot_json
       FROM shot_timed_visual_reviews
       WHERE project_id = ?`,
      projectId,
    );
    for (const row of rows) {
      map.set(row.event_key, {
        takeId: row.take_id,
        mediaSha256: row.media_sha256,
        snapshot: row.snapshot_json,
      });
    }
  } catch {
    // Table may not exist on unmigrated legacy read-only DBs
  }
  return map;
}

export function confirmTimedVisualReviewInDb(
  db: SqliteDriver,
  workspace: ProjectWorkspace,
  shotId: string,
  eventKey: string,
  expected?: TimedVisualReviewStamp,
): { ok: boolean; message: string } {
  const shot = workspace.shots.find((s) => s.id === shotId);
  if (!shot) return { ok: false, message: "镜头不存在" };
  const take = resolvePreviewVisualTake(shot, workspace.takes);
  if (!take || take.kind !== "video" || !take.mediaSha256) {
    return { ok: false, message: "当前镜头缺少有效的视频版本或 SHA-256 摘要，无法登记时码复核。" };
  }
  const sfxMatch = (shot.actionSfxCues ?? []).find(
    (cue) => timedVisualEventKey(shot.id, cue) === eventKey,
  );
  const overlayMatch =
    shot.overlayCard && timedVisualEventKey(shot.id, shot.overlayCard) === eventKey
      ? shot.overlayCard
      : null;
  const targetEvent = sfxMatch ?? overlayMatch;
  if (!targetEvent) {
    return { ok: false, message: "未找到对应的动作音效或画面包装事件。" };
  }
  const stamp = makeTimedVisualReview(shot, take, targetEvent);
  if (expected && (expected.takeId !== stamp.takeId || expected.mediaSha256 !== stamp.mediaSha256 ||
      expected.snapshot !== stamp.snapshot)) {
    return { ok: false, message: "视频版本或时码已变化，请重新核对。" };
  }
  const issue = timedVisualIntegrityIssues({ ...workspace, shots: [shot] }, workspace.dirPath, shot.episodeId)[0];
  if (issue) return { ok: false, message: issue };
  db.run(
    `INSERT INTO shot_timed_visual_reviews
      (project_id, shot_id, event_key, take_id, media_sha256, snapshot_json, reviewed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, shot_id, event_key) DO UPDATE SET
       take_id = excluded.take_id,
       media_sha256 = excluded.media_sha256,
       snapshot_json = excluded.snapshot_json,
       reviewed_at = excluded.reviewed_at`,
    workspace.project.id,
    shot.id,
    eventKey,
    stamp.takeId,
    stamp.mediaSha256,
    stamp.snapshot,
    new Date().toISOString(),
  );
  return { ok: true, message: "已登记当前视频版本的时码复核确认。" };
}

/**
 * Checks whether an episode's timed visual bindings (action SFX & overlay cards) pass integrity
 * and review currency checks before export.
 * - Video file SHA-256 integrity on disk is ALWAYS verified.
 * - When `requireExplicitTimedReviews` is true (default when invoked directly), every timed event
 *   must have a matching current review stamp; when false, any previously recorded stamp that became
 *   stale after a take or timing edit still blocks export.
 */
export function exportVisualReviewProblem(
  workspace: ProjectWorkspace,
  projectDir: string,
  episodeId: string,
  options?: { db?: SqliteDriver; requireExplicitTimedReviews?: boolean },
): string | null {
  // Match renderShotSegment: a video keeps its native camera move; only an added shake needs review here.
  for (const shot of workspace.shots) {
    if (shot.episodeId !== episodeId || !hasDynamicPostMotion(shot)) continue;
    const take = resolvePreviewVisualTake(shot, workspace.takes);
    if (take?.kind !== "video") continue;
    const review = readShotMotionReviewFromProjectDir(projectDir, shot.id);
    const decision = verifyMotionReviewMediaIntegrity({ dirPath: projectDir }, shot, take, review);
    if (!decision.allowDynamicShake || !decision.reviewValid)
      return decision.blockingReason ?? "视频震屏授权已失效，请重新复核运动。";
  }
  const integrity = timedVisualIntegrityIssues(workspace, projectDir, episodeId)[0];
  if (integrity) return integrity;

  const persisted = options?.db
    ? loadTimedVisualReviewsInDb(options.db, workspace.project.id)
    : undefined;
  const requireExplicit = options?.requireExplicitTimedReviews ?? true;
  const pending = pendingTimedVisualReviews(workspace, episodeId, persisted, {
    onlyPreviouslyReviewed: !requireExplicit,
  });
  if (pending.length) {
    return `${pending[0]}与当前视频版本的对应关系待核对，请逐项复核时码后再导出。`;
  }
  return null;
}
