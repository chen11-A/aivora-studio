import { existsSync } from "node:fs";
import { resolveActiveVisualTake, resolvePreviewVisualTake } from "../../shared/media-selection";
import {
  hasRequestedPostCameraMotion,
  resolveMotionOverlayDecision,
  type MotionOverlayDecision,
  type ShotMotionReview,
} from "../../shared/motion-review";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { getShotMotionReview } from "../storage/motion-review-store";
import type { ProjectStore } from "../storage/project-store";
import { resolveConfinedMediaPath } from "./media-protocol";

/**
 * Verifies on-disk SHA-256 of the selected take before evaluating motion overlay authorization.
 * If the media file on disk was modified or deleted after review, invalidates the decision
 * without silently mutating any shot or take records.
 */
export function verifyMotionReviewMediaIntegrity(
  workspace: Pick<ProjectWorkspace, "dirPath">,
  shot: Shot,
  take: Take | null | undefined,
  review: ShotMotionReview | null | undefined,
): MotionOverlayDecision {
  if (!take) {
    return resolveMotionOverlayDecision(shot, take, review);
  }
  const confined = resolveConfinedMediaPath(workspace.dirPath, take.mediaPath);
  const diskSha = confined && existsSync(confined) ? sha256FileSyncChunked(confined) : null;

  if (take.mediaSha256 && diskSha !== take.mediaSha256) {
    const tamperedTake: Take = { ...take, mediaSha256: diskSha ?? "" };
    const decision = resolveMotionOverlayDecision(shot, tamperedTake, review);
    if (!decision.allowOverlay || hasRequestedPostCameraMotion(shot)) {
      const msg = `镜头「${shot.title}」已复核的视频文件在磁盘上缺失或内容哈希已变化，原运动叠加授权已失效，请重新看片复核。`;
      return {
        ...decision,
        status: "stale",
        allowOverlay: false,
        allowDynamicShake: false,
        allowPostCameraMove: false,
        reviewValid: false,
        reviewInvalidated: true,
        blockingReason: msg,
        reason: msg,
      };
    }
    return {
      ...decision,
      reviewValid: false,
      reviewInvalidated: Boolean(review),
    };
  }

  return resolveMotionOverlayDecision(shot, take, review);
}

export function evaluateShotMotionOverlay(
  projects: ProjectStore,
  input: { projectId: string; shotId: string },
): { review: ShotMotionReview | null; decision: MotionOverlayDecision } {
  const ws = projects.openProject(input.projectId);
  const shot = ws.shots.find((s) => s.id === input.shotId);
  if (!shot) throw new Error("找不到指定镜头。");
  const take = resolveActiveVisualTake(shot, ws.takes) ?? resolvePreviewVisualTake(shot, ws.takes);
  const review = getShotMotionReview(projects, input.projectId, input.shotId);
  const decision = verifyMotionReviewMediaIntegrity(ws, shot, take, review);
  return { review, decision };
}

export function collectEpisodeMotionReviewIssues(
  workspace: ProjectWorkspace,
  episodeId: string,
  reviewsByShotId: Readonly<Record<string, ShotMotionReview | undefined>>,
  shotIds?: string[],
): Array<{ shotId: string; decision: MotionOverlayDecision }> {
  const shots = workspace.shots.filter(
    (s) => s.episodeId === episodeId && (!shotIds || shotIds.includes(s.id)),
  );
  const issues: Array<{ shotId: string; decision: MotionOverlayDecision }> = [];
  for (const shot of shots) {
    const take = resolveActiveVisualTake(shot, workspace.takes) ?? resolvePreviewVisualTake(shot, workspace.takes);
    const decision = verifyMotionReviewMediaIntegrity(workspace, shot, take, reviewsByShotId[shot.id]);
    if (!decision.allowOverlay) {
      issues.push({ shotId: shot.id, decision });
    }
  }
  return issues;
}
