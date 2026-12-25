import { isVideoMediaPath, resolvePreviewVisualTake, resolveShotTrimWindow } from "./media-selection";
import type { ProjectWorkspace, Shot, Take } from "./types/domain";

export type MotionReview = { takeId: string; mediaSha256: string; basis: string; sourceMotion: "unknown" | "still" | "moving"; primary: "source" | "post"; overlayApproved: boolean; reviewedAt: string };
export function motionReviewBasis(shot: Shot, take: Take): string {
  const win = resolveShotTrimWindow(shot);
  return JSON.stringify({ takeId: take.id, mediaSha256: take.mediaSha256, trimInSec: win.trimInSec, trimOutSec: win.trimOutSec, playbackRate: win.playbackRate, freezeTailSec: win.freezeTailSec, impactFx: shot.impactFx ?? "none", reframe: shot.reframe ?? null });
}
export function hasDynamicPostMotion(shot: Shot): boolean { return shot.impactFx === "shake_light" || shot.impactFx === "shake_heavy"; }
export function isMotionReviewCurrent(shot: Shot, take: Take, review: MotionReview | undefined): boolean {
  return Boolean(take.mediaSha256 && review?.overlayApproved && review.takeId === take.id && review.mediaSha256 === take.mediaSha256 && review.basis === motionReviewBasis(shot, take));
}
export function pendingMotionReviews(workspace: ProjectWorkspace, episodeId: string): string[] {
  return workspace.shots.filter(shot => shot.episodeId === episodeId).flatMap(shot => {
    const take = resolvePreviewVisualTake(shot, workspace.takes);
    if (!take || !isVideoMediaPath(take.mediaPath) || !hasDynamicPostMotion(shot) || isMotionReviewCurrent(shot, take, workspace.motionReviews?.[shot.id])) return [];
    return [`「${shot.title}」视频已有运动未知；后期震屏叠加需作者看片确认，素材或变换变化后须重新确认。`];
  });
}
