import { existsSync } from "node:fs";
import { resolvePreviewVisualTake } from "../../shared/media-selection";
import { hasDynamicPostMotion, isMotionReviewCurrent, pendingMotionReviews } from "../../shared/motion-review";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { resolveConfinedMediaPath } from "./media-protocol";

export function motionReviewProblems(workspace: ProjectWorkspace, episodeId: string, shotIds?: string[]): string[] {
  const scope = shotIds ? { ...workspace, shots: workspace.shots.filter(shot => shotIds.includes(shot.id)) } : workspace;
  const problems = pendingMotionReviews(scope, episodeId);
  for (const shot of scope.shots.filter(s => s.episodeId === episodeId && hasDynamicPostMotion(s))) {
    const take = resolvePreviewVisualTake(shot, workspace.takes);
    if (!take || take.kind !== "video" || !isMotionReviewCurrent(shot, take, workspace.motionReviews?.[shot.id])) continue;
    const file = resolveConfinedMediaPath(workspace.dirPath, take.mediaPath);
    if (!file || !existsSync(file) || sha256FileSyncChunked(file) !== take.mediaSha256) problems.push(`「${shot.title}」已核运动的视频文件发生变化，请重新确认。`);
  }
  return problems;
}
