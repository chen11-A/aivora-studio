import { hasActiveReframe } from "./types/v24-cinematics";
import { isVideoMediaPath, resolveShotTrimWindow } from "./media-selection";
import type { Shot, Take } from "./types/domain";

/** R56 source motion / executor classification enum. */
export const MOTION_SOURCE_TYPES = [
  "none",
  "source_video_motion",
  "model_camera_move",
  "post_motion",
] as const;
export type MotionSourceType = (typeof MOTION_SOURCE_TYPES)[number];

export const MOTION_SOURCE_LABELS: Record<MotionSourceType, string> = {
  none: "无明显运动（静止素材）",
  source_video_motion: "原视频已有运动",
  model_camera_move: "模型生成运镜",
  post_motion: "后期运镜/特效",
};

export function isMotionSourceType(value: unknown): value is MotionSourceType {
  return typeof value === "string" && (MOTION_SOURCE_TYPES as readonly string[]).includes(value);
}

export type ShotMotionReview = {
  shotId: string;
  projectId: string;
  takeId: string;
  mediaSha256: string;
  basis: string;
  sourceMotionType: MotionSourceType;
  primaryExecutor: MotionSourceType;
  overlayApproved: boolean;
  approvalNote: string;
  reviewedAt: string;
};

export type SaveShotMotionReviewInput = {
  projectId: string;
  shotId: string;
  sourceMotionType: MotionSourceType;
  primaryExecutor: MotionSourceType;
  overlayApproved: boolean;
  approvalNote?: string;
  /** Required for overlay authorization. Other review records may omit it. */
  expectedBasis?: string;
};

export type MotionOverlayStatus =
  | "no_overlay"
  | "allow_still"
  | "approved"
  | "blocked"
  | "stale"
  | "needs_review";

export type MotionOverlayDecision = {
  status: MotionOverlayStatus;
  /** Whether post-production motion overlay (推拉/摇移/ken-burns/动态震屏) is permitted. */
  allowOverlay: boolean;
  /** Whether post cameraMove (ken-burns push/pull/pan) is permitted on this take. */
  allowPostCameraMove: boolean;
  /** Whether dynamic impactFx shake is permitted on this take. */
  allowDynamicShake: boolean;
  /** Whether a recorded review exists and matches takeId, mediaSha256, and motion basis. */
  reviewValid: boolean;
  /** True when a prior review existed but was invalidated by take/hash/parameter change. */
  reviewInvalidated: boolean;
  primaryExecutor: MotionSourceType;
  sourceMotionType: MotionSourceType;
  requestedPostMotions: string[];
  blockingReason: string | null;
  reason: string;
};

export function hasDynamicPostMotion(shot: Pick<Shot, "impactFx">): boolean {
  return shot.impactFx === "shake_light" || shot.impactFx === "shake_heavy";
}

export function hasPostCameraMove(shot: Pick<Shot, "cameraMove">): boolean {
  return Boolean(shot.cameraMove && shot.cameraMove !== "固定");
}

export function hasRequestedPostCameraMotion(shot: Pick<Shot, "cameraMove" | "impactFx">): boolean {
  return hasPostCameraMove(shot) || hasDynamicPostMotion(shot);
}

export function requestedPostMotionLabels(shot: Pick<Shot, "cameraMove" | "impactFx">): string[] {
  const labels: string[] = [];
  if (hasPostCameraMove(shot)) labels.push(`后期运镜「${shot.cameraMove}」`);
  if (shot.impactFx === "shake_light") labels.push("后期微震屏");
  if (shot.impactFx === "shake_heavy") labels.push("后期强震屏");
  return labels;
}

/** Deterministic digest basis capturing take identity, file hash, and shot motion/trim parameters. */
export function motionReviewBasis(shot: Shot, take: Take): string {
  const win = resolveShotTrimWindow(shot);
  return JSON.stringify({
    shotId: shot.id,
    takeId: take.id,
    mediaPath: take.mediaPath,
    cadence: shot.frameCadence ?? "native",
    referenceVideo: shot.videoGenMode === "multimodal_ref" ? shot.referenceVideoPath ?? null : null,
    mediaSha256: take.mediaSha256 ?? "",
    trimInSec: win.trimInSec,
    trimOutSec: win.trimOutSec,
    playbackRate: win.playbackRate,
    freezeTailSec: win.freezeTailSec,
    cameraMove: shot.cameraMove ?? "固定",
    impactFx: shot.impactFx ?? "none",
    reframe: shot.reframe ?? null,
  });
}

export function isMotionReviewCurrent(
  shot: Shot,
  take: Take | null | undefined,
  review: ShotMotionReview | null | undefined,
): boolean {
  if (!take || !review || !take.mediaSha256) return false;
  if (review.shotId !== shot.id || take.shotId !== shot.id || review.takeId !== take.id) return false;
  if (review.mediaSha256 !== take.mediaSha256) return false;
  if (!review.basis || review.basis !== motionReviewBasis(shot, take)) return false;
  return true;
}

function describeInvalidation(shot: Shot, take: Take, review: ShotMotionReview): string {
  if (review.takeId !== take.id) {
    return `镜头「${shot.title}」所选素材版本（Take）已更换，原运动复核已失效，请重新看片复核。`;
  }
  if (!take.mediaSha256 || review.mediaSha256 !== take.mediaSha256) {
    return `镜头「${shot.title}」素材媒体哈希（SHA-256）已变化，原运动复核已失效，请重新看片复核。`;
  }
  return `镜头「${shot.title}」的运镜、裁切、变速或特效参数已修改，原运动复核已失效，请重新看片复核。`;
}

/**
 * Pure decision function for export / preview / plan guards (R56).
 * Rules:
 * - Static image take has no source video motion -> post cameraMove / shake is allowed as sole motion executor.
 * - Video take with NO requested post motion (固定 & no shake) -> allowed, preserves source motion untouched.
 * - Video take WITH requested post motion (推拉/摇移/ken-burns or dynamic shake):
 *   - Selected take or mediaSha256 or motion basis changed -> review invalidated -> blocked (status "stale").
 *   - No review yet -> unauthorized -> blocked (status "needs_review").
 *   - Review says source already has motion (source_video_motion / model_camera_move / post_motion):
 *     - overlayApproved === true -> allowed (status "approved").
 *     - overlayApproved === false -> blocked (status "blocked").
 *   - Review says sourceMotionType === "none" (confirmed static video):
 *     - never implies permission to add dynamic shake.
 * Never mutates shot, take, or review.
 */
export function resolveMotionOverlayDecision(
  shot: Shot,
  take: Take | null | undefined,
  review: ShotMotionReview | null | undefined,
): MotionOverlayDecision {
  const video = take && (take.kind === "video" || isVideoMediaPath(take.mediaPath));
  const effective = !video && take && hasActiveReframe(shot.reframe) ? { ...shot, cameraMove: "固定" as const } : shot;
  const requested = requestedPostMotionLabels(effective).map(label =>
    video ? label.replace("后期运镜", "模型运镜要求") : label);
  const requestsPostMove = hasPostCameraMove(effective);
  const requestsShake = hasDynamicPostMotion(shot);
  const requestsAnyPost = requestsPostMove || requestsShake;

  if (!take) {
    return {
      status: "needs_review",
      allowOverlay: !requestsAnyPost,
      allowPostCameraMove: false,
      allowDynamicShake: false,
      reviewValid: false,
      reviewInvalidated: Boolean(review),
      primaryExecutor: requestsAnyPost ? "post_motion" : "none",
      sourceMotionType: "none",
      requestedPostMotions: requested,
      blockingReason: requestsAnyPost
        ? `镜头「${shot.title}」尚未选定有效画面素材，无法判定运动叠加授权。`
        : null,
      reason: `镜头「${shot.title}」尚未选定有效画面素材，无法核验素材原生运动。`,
    };
  }

  const isVideo = take.kind === "video" || isVideoMediaPath(take.mediaPath);
  const current = isMotionReviewCurrent(shot, take, review);
  const invalidated = Boolean(review && !current);

  if (!isVideo) {
    if (current && review && review.sourceMotionType !== "none" && requestsAnyPost && !review.overlayApproved) {
      const msg = `镜头「${shot.title}」已标记素材含「${MOTION_SOURCE_LABELS[review.sourceMotionType]}」，未经授权不得叠加${requested.join("与")}。`;
      return {
        status: "blocked",
        allowOverlay: false,
        allowPostCameraMove: false,
        allowDynamicShake: false,
        reviewValid: true,
        reviewInvalidated: false,
        primaryExecutor: review.primaryExecutor,
        sourceMotionType: review.sourceMotionType,
        requestedPostMotions: requested,
        blockingReason: msg,
        reason: msg,
      };
    }
    return {
      status: requestsAnyPost ? "allow_still" : "no_overlay",
      allowOverlay: true,
      allowPostCameraMove: requestsPostMove,
      allowDynamicShake: requestsShake,
      reviewValid: current,
      reviewInvalidated: invalidated,
      primaryExecutor: requestsAnyPost ? "post_motion" : "none",
      sourceMotionType: "none",
      requestedPostMotions: requested,
      blockingReason: null,
      reason: requestsAnyPost
        ? `镜头「${shot.title}」当前为静帧图片素材，不含原生视频运动，允许由后期单独执行${requested.join("、")}。`
        : `镜头「${shot.title}」当前为静帧图片且未设置后期运镜。`,
    };
  }

  // Video take branch
  if (!requestsAnyPost) {
    const sourceType: MotionSourceType = current && review ? review.sourceMotionType : "source_video_motion";
    const executor: MotionSourceType = current && review ? review.primaryExecutor : sourceType;
    return {
      status: "no_overlay",
      allowOverlay: true,
      allowPostCameraMove: false,
      allowDynamicShake: false,
      reviewValid: current,
      reviewInvalidated: invalidated,
      primaryExecutor: executor,
      sourceMotionType: sourceType,
      requestedPostMotions: [],
      blockingReason: null,
      reason: invalidated
        ? `镜头「${shot.title}」当前未请求后期运镜（固定/无震屏），保留原视频运动；原复核记录因素材或参数变更已失效。`
        : `镜头「${shot.title}」未请求动态叠加，剪回保留原片。${current ? "已登记主执行者为" + MOTION_SOURCE_LABELS[executor] : "原生运动类型待核。"}`,
    };
  }

  // Video take + post motion requested (推拉/摇移/ken-burns or shake)
  if (invalidated && review) {
    const staleMsg = `${describeInvalidation(shot, take, review)} 未经重新授权不得叠加${requested.join("与")}。`;
    return {
      status: "stale",
      allowOverlay: false,
      allowPostCameraMove: false,
      allowDynamicShake: false,
      reviewValid: false,
      reviewInvalidated: true,
      primaryExecutor: review.primaryExecutor,
      sourceMotionType: review.sourceMotionType,
      requestedPostMotions: requested,
      blockingReason: staleMsg,
      reason: staleMsg,
    };
  }

  if (!review) {
    const msg = `镜头「${shot.title}」为视频素材（可能已含原生运镜），${requested.join("与")}未经运动复核与授权不得叠加；请先看片确认原运动类型并明确授权，或将运镜改为固定。`;
    return {
      status: "needs_review",
      allowOverlay: false,
      allowPostCameraMove: false,
      allowDynamicShake: false,
      reviewValid: false,
      reviewInvalidated: false,
      primaryExecutor: "source_video_motion",
      sourceMotionType: "source_video_motion",
      requestedPostMotions: requested,
      blockingReason: msg,
      reason: msg,
    };
  }

  // Current, valid review exists for this exact video take + hash + parameters
  if (review.sourceMotionType === "none" && !requestsShake) {
    return {
      status: "approved",
      allowOverlay: true,
      allowPostCameraMove: false,
      allowDynamicShake: false,
      reviewValid: true,
      reviewInvalidated: false,
      primaryExecutor: review.primaryExecutor === "none" ? "post_motion" : review.primaryExecutor,
      sourceMotionType: "none",
      requestedPostMotions: requested,
      blockingReason: null,
      reason: `镜头「${shot.title}」已复核确认视频素材无明显原生运动，新生成按镜头运镜要求复核，剪回视频不再推拉。`,
    };
  }

  if (review.overlayApproved) {
    return {
      status: "approved",
      allowOverlay: true,
      allowPostCameraMove: false,
      allowDynamicShake: requestsShake,
      reviewValid: true,
      reviewInvalidated: false,
      primaryExecutor: review.primaryExecutor,
      sourceMotionType: review.sourceMotionType,
      requestedPostMotions: requested,
      blockingReason: null,
      reason: `镜头「${shot.title}」已复核素材运动（${MOTION_SOURCE_LABELS[review.sourceMotionType]}，主执行者：${MOTION_SOURCE_LABELS[review.primaryExecutor]}）并明确授权叠加${requested.join("、")}${review.approvalNote ? `（说明：${review.approvalNote}）` : ""}。`,
    };
  }

  const blockMsg = review.sourceMotionType === "none" && requestsShake
    ? `镜头「${shot.title}」虽记录无明显运动，仍须明确授权后期震屏。`
    : `镜头「${shot.title}」已确认素材含「${MOTION_SOURCE_LABELS[review.sourceMotionType]}」，未经授权不得叠加${requested.join("与")}；请在运动复核面板勾选授权叠加，或将后期运镜改为固定并关闭震屏。`;
  return {
    status: "blocked",
    allowOverlay: false,
    allowPostCameraMove: false,
    allowDynamicShake: false,
    reviewValid: true,
    reviewInvalidated: false,
    primaryExecutor: review.primaryExecutor,
    sourceMotionType: review.sourceMotionType,
    requestedPostMotions: requested,
    blockingReason: blockMsg,
    reason: blockMsg,
  };
}
