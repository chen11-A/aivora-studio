import {
  isMotionSourceType,
  MOTION_SOURCE_LABELS,
  type MotionOverlayDecision,
  type ShotMotionReview,
} from "../../shared/motion-review";
import {
  normalizeShotRelationInput,
  type ShotRelation,
} from "../../shared/shot-relations";
import {
  normalizeSceneSpatialProfileInput,
  reviewSceneSpatialContinuity,
  type SceneSpatialProfile,
} from "../../shared/spatial-scene-profile";
import type { V33SpatialDesktopApi } from "../../shared/types/v33-spatial-ipc";
import { sameCalibrationSlot } from "../../shared/spatial-calibration";

/**
 * Browser / happy-dom stateful preview stubs for v3.3 Spatial area methods.
 * Supports full in-memory round-trips for UI verification without touching real disks or network.
 */
export function createV33SpatialPreviewApi(): V33SpatialDesktopApi {
  const profiles = new Map<string, SceneSpatialProfile>();
  const relations = new Map<string, ShotRelation>();
  const motionReviews = new Map<string, ShotMotionReview>();
  let seq = 1;

  const profileKey = (projectId: string, sceneId: string) => `${projectId}::${sceneId}`;
  const motionKey = (projectId: string, shotId: string) => `${projectId}::${shotId}`;

  return {
    async v33SpatialGetSceneProfile({ projectId, sceneId }) {
      return profiles.get(profileKey(projectId, sceneId)) ?? null;
    },

    async v33SpatialListSceneProfiles({ projectId }) {
      return [...profiles.values()].filter((p) => p.projectId === projectId);
    },

    async v33SpatialSaveSceneProfile(rawInput) {
      const input = normalizeSceneSpatialProfileInput(rawInput);
      const key = profileKey(input.projectId, input.sceneId);
      const existing = profiles.get(key);
      if (rawInput.expectedVersion !== undefined && rawInput.expectedVersion !== (existing?.version ?? 0)) {
        throw new Error("空间档案版本已变化，请重新打开后核对。");
      }
      const alignment = rawInput.pageAlignment;
      const saved: SceneSpatialProfile = {
        sceneId: input.sceneId,
        projectId: input.projectId,
        doors: input.doors,
        occluders: input.occluders,
        primaryAxis: input.primaryAxis,
        intentionalAxisCrossings: input.intentionalAxisCrossings,
        evidenceKind: input.evidenceKind,
        evidenceNote: input.evidenceNote,
        ...(alignment && existing ? existing : {}),
        pageAlignments: alignment
          ? [...(existing?.pageAlignments ?? []).filter(item => !sameCalibrationSlot(item,alignment)), alignment]
          : existing?.pageAlignments,
        version: existing ? existing.version + 1 : 1,
        updatedAt: new Date().toISOString(),
      };
      profiles.set(key, saved);
      return saved;
    },

    async v33SpatialReviewSceneContinuity({ projectId, sceneId }) {
      const profile = profiles.get(profileKey(projectId, sceneId)) ?? null;
      const projectRelations = [...relations.values()].filter((r) => r.projectId === projectId);
      return reviewSceneSpatialContinuity({
        profile,
        sceneId,
        shots: [],
        relations: projectRelations,
      });
    },

    async v33SpatialListShotRelations({ projectId, shotId }) {
      return [...relations.values()].filter(
        (r) =>
          r.projectId === projectId &&
          (!shotId || r.fromShotId === shotId || r.toShotId === shotId),
      );
    },

    async v33SpatialSaveShotRelation(rawInput) {
      const input = normalizeShotRelationInput(rawInput);
      const now = new Date().toISOString();
      const existing = input.id ? relations.get(input.id) : undefined;
      const id = existing?.id ?? input.id ?? `srel_preview_${seq++}`;
      const saved: ShotRelation = {
        id,
        projectId: input.projectId,
        fromShotId: input.fromShotId,
        toShotId: input.toShotId,
        relationType: input.relationType,
        actionHandoff: input.actionHandoff,
        returnToShotId: input.returnToShotId,
        timeJumpLabel: input.timeJumpLabel,
        intentionalException: input.intentionalException,
        exceptionReason: input.exceptionReason,
        evidenceKind: input.evidenceKind,
        evidenceNote: input.evidenceNote,
        reviewBasis: input.expectedBasis,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      relations.set(id, saved);
      return saved;
    },

    async v33SpatialDeleteShotRelation({ projectId, relationId }) {
      const existing = relations.get(relationId);
      if (!existing || existing.projectId !== projectId) return { deleted: false };
      relations.delete(relationId);
      return { deleted: true };
    },

    async v33SpatialCheckShotRelations({ projectId, shotId }) {
      const matching = [...relations.values()].filter(
        (r) =>
          r.projectId === projectId &&
          (!shotId || r.fromShotId === shotId || r.toShotId === shotId),
      );
      return { relations: matching, items: [], status: "pass" };
    },

    async v33SpatialGetMotionReview({ projectId, shotId }) {
      return motionReviews.get(motionKey(projectId, shotId)) ?? null;
    },

    async v33SpatialListMotionReviews({ projectId }) {
      return [...motionReviews.values()].filter((r) => r.projectId === projectId);
    },

    async v33SpatialSaveMotionReview(rawInput) {
      if (!isMotionSourceType(rawInput.sourceMotionType)) {
        throw new Error("未知的源运动类型。");
      }
      if (!isMotionSourceType(rawInput.primaryExecutor)) {
        throw new Error("未知的主执行者类型。");
      }
      if (typeof rawInput.overlayApproved !== "boolean" || (rawInput.overlayApproved && !rawInput.expectedBasis)) {
        throw new Error("请先核对当前版本，再明确选择是否授权叠加。");
      }
      let takeId = "preview_take";
      let mediaSha256 = "preview_sha256";
      if (rawInput.expectedBasis) {
        try {
          const parsed = JSON.parse(rawInput.expectedBasis) as {
            takeId?: string;
            mediaSha256?: string;
          };
          if (parsed.takeId) takeId = parsed.takeId;
          if (parsed.mediaSha256) mediaSha256 = parsed.mediaSha256;
        } catch {
          // Keep preview defaults
        }
      }
      const saved: ShotMotionReview = {
        shotId: rawInput.shotId,
        projectId: rawInput.projectId,
        takeId,
        mediaSha256,
        basis: rawInput.expectedBasis ?? "",
        sourceMotionType: rawInput.sourceMotionType,
        primaryExecutor: rawInput.primaryExecutor,
        overlayApproved: rawInput.overlayApproved,
        approvalNote: String(rawInput.approvalNote ?? "").trim().slice(0, 400),
        reviewedAt: new Date().toISOString(),
      };
      motionReviews.set(motionKey(rawInput.projectId, rawInput.shotId), saved);
      return saved;
    },

    async v33SpatialEvaluateMotionOverlay({ projectId, shotId }) {
      const review = motionReviews.get(motionKey(projectId, shotId)) ?? null;
      const decision: MotionOverlayDecision = review
        ? {
            status: review.overlayApproved ? "approved" : "blocked",
            allowOverlay: review.overlayApproved,
            allowPostCameraMove: false,
            allowDynamicShake: review.overlayApproved,
            reviewValid: true,
            reviewInvalidated: false,
            primaryExecutor: review.primaryExecutor,
            sourceMotionType: review.sourceMotionType,
            requestedPostMotions: [],
            blockingReason:
              review.overlayApproved
                ? null
                : `已标记素材含「${MOTION_SOURCE_LABELS[review.sourceMotionType]}」，未经授权不得叠加后期运镜。`,
            reason:
              review.overlayApproved
                ? `已复核运动（${MOTION_SOURCE_LABELS[review.sourceMotionType]}）。`
                : `已标记素材含「${MOTION_SOURCE_LABELS[review.sourceMotionType]}」，未经授权不得叠加后期运镜。`,
          }
        : {
            status: "needs_review",
            allowOverlay: false,
            allowPostCameraMove: false,
            allowDynamicShake: false,
            reviewValid: false,
            reviewInvalidated: false,
            primaryExecutor: "source_video_motion",
            sourceMotionType: "source_video_motion",
            requestedPostMotions: [],
            blockingReason: "尚未完成运动复核授权。",
            reason: "尚未完成运动复核授权。",
          };
      return { review, decision };
    },
  };
}
