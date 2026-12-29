import { resolveActiveVisualTake } from "../../shared/media-selection";
import {
  hasDynamicPostMotion,
  hasRequestedPostCameraMotion,
  MOTION_SOURCE_LABELS,
  requestedPostMotionLabels,
} from "../../shared/motion-review";
import { verifyMotionReviewMediaIntegrity } from "../media/motion-review-integrity";
import {
  getShotMotionReview,
  readShotMotionReviewFromProjectDir,
} from "../storage/motion-review-store";
import type { PlanExtension } from "./plan-extension";

/**
 * v3.3 Spatial area PlanExtensions, mounted by default in GenerationJobQueue.resolveExtensions().
 *
 * R56 guard (`v33-spatial-motion-overlay-guard`):
 * Blocks a video generation plan when it requests overlaid camera/post motion (推拉/摇移/ken-burns
 * or dynamic shake) while the shot's source material already has motion and lacks a current,
 * hash-valid authorization in `shot_motion_reviews`.
 */
export function createV33SpatialPlanExtensions(): PlanExtension[] {
  return [
    {
      id: "v33-spatial-motion-overlay-guard",
      beforeBuild(ctx) {
        if (ctx.kind !== "video" || ctx.isPortrait || !ctx.shot) return null;
        const shot = ctx.shot;
        if (!hasRequestedPostCameraMotion(shot)) return null;

        const review = getShotMotionReview(ctx.projects, ctx.workspace.project.id, shot.id);
        const activeTake = resolveActiveVisualTake(shot, ctx.workspace.takes);
        const activeVideoTake = activeTake && activeTake.kind === "video" ? activeTake : null;
        const hasRefVideo = shot.videoGenMode === "multimodal_ref" && Boolean(shot.referenceVideoPath);

        if (hasDynamicPostMotion(shot) && hasRefVideo &&
          (!activeVideoTake || activeVideoTake.mediaPath !== shot.referenceVideoPath)) {
          return { blockingReason: "参考视频与当前采用版不同，不能沿用震屏授权。请先关闭震屏，待回片后再单独复核。" };
        }
        if (review) {
          if (activeVideoTake) {
            const decision = verifyMotionReviewMediaIntegrity(
              ctx.workspace,
              shot,
              activeVideoTake,
              review,
            );
            if (!decision.allowOverlay) {
              return { blockingReason: decision.blockingReason ?? decision.reason };
            }
            return {
              notice: "当前视频只保留自带推拉。新生成由视频模型执行运镜，回片震屏须按新版另行授权。",
              extraInputHashParts: {
                v33SpatialMotionReview: `${review.takeId}:${review.mediaSha256}:${review.overlayApproved}:${review.reviewedAt}`,
              },
            };
          }
          // Even if no active video take is currently selected (e.g. reference video workflow),
          // an explicit review recording existing source motion without overlay approval blocks overlay.
          if (review.sourceMotionType !== "none" && !review.overlayApproved) {
            const requested = requestedPostMotionLabels(shot).join("与");
            return {
              blockingReason: `镜头「${shot.title}」已标记素材含「${MOTION_SOURCE_LABELS[review.sourceMotionType]}」，未经授权不得叠加${requested}；请先在运动复核面板明确授权叠加，或将运镜设为固定。`,
            };
          }
          return null;
        }

        // Without a review record, dynamic post shake on an existing/reference video cannot stack blindly.
        if (hasDynamicPostMotion(shot) && (activeVideoTake || hasRefVideo)) {
          const requested = requestedPostMotionLabels(shot).join("与");
          return {
            blockingReason: `镜头「${shot.title}」已有视频素材或参考视频，${requested}未经运动复核授权不得叠加；请先看片确认原运动类型并授权叠加。`,
          };
        }

        return null;
      },
      detectDrift(ctx) {
        if (ctx.plan.kind !== "video" || ctx.plan.assetId || !ctx.shot) return [];
        const shot = ctx.shot;
        if (!hasRequestedPostCameraMotion(shot)) return [];

        const review = readShotMotionReviewFromProjectDir(ctx.workspace.dirPath, shot.id);
        const activeTake = resolveActiveVisualTake(shot, ctx.workspace.takes);
        const activeVideoTake = activeTake && activeTake.kind === "video" ? activeTake : null;
        const hasRefVideo = shot.videoGenMode === "multimodal_ref" && Boolean(shot.referenceVideoPath);

        if (hasDynamicPostMotion(shot) && hasRefVideo &&
          (!activeVideoTake || activeVideoTake.mediaPath !== shot.referenceVideoPath)) {
          return ["震屏授权与参考视频版本不匹配"];
        }
        if (review) {
          if (activeVideoTake) {
            const decision = verifyMotionReviewMediaIntegrity(
              ctx.workspace,
              shot,
              activeVideoTake,
              review,
            );
            if (!decision.allowOverlay) {
              return [decision.blockingReason ?? "视频运动叠加授权已失效或未通过复核"];
            }
            return [];
          }
          if (review.sourceMotionType !== "none" && !review.overlayApproved) {
            return ["素材已含运镜且未经授权叠加"];
          }
          return [];
        }

        if (hasDynamicPostMotion(shot) && (activeVideoTake || hasRefVideo)) {
          return ["动态震屏叠加尚未完成运动复核授权"];
        }

        return [];
      },
    },
  ];
}
