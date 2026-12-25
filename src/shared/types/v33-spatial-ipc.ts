import type {
  MotionOverlayDecision,
  SaveShotMotionReviewInput,
  ShotMotionReview,
} from "../motion-review";
import type { SaveShotRelationInput, ShotRelation } from "../shot-relations";
import type { SpatialCheckItem, SpatialCheckStatus } from "../spatial-evidence";
import type {
  SaveSceneSpatialProfileInput,
  SceneSpatialProfile,
  SceneSpatialReviewReport,
} from "../spatial-scene-profile";

/**
 * v3.3 Spatial area IPC contract (owned exclusively by the spatial worktree).
 * Channels follow "aivora:v33:spatial:<action>" and are spread automatically into
 * IPC_CHANNELS / AivoraDesktopApi / IPC_INVOKE_SPEC.
 */
export const V33_SPATIAL_IPC_CHANNELS = {
  V33_SPATIAL_GET_SCENE_PROFILE: "aivora:v33:spatial:get-scene-profile",
  V33_SPATIAL_LIST_SCENE_PROFILES: "aivora:v33:spatial:list-scene-profiles",
  V33_SPATIAL_SAVE_SCENE_PROFILE: "aivora:v33:spatial:save-scene-profile",
  V33_SPATIAL_REVIEW_SCENE_CONTINUITY: "aivora:v33:spatial:review-scene-continuity",
  V33_SPATIAL_LIST_SHOT_RELATIONS: "aivora:v33:spatial:list-shot-relations",
  V33_SPATIAL_SAVE_SHOT_RELATION: "aivora:v33:spatial:save-shot-relation",
  V33_SPATIAL_DELETE_SHOT_RELATION: "aivora:v33:spatial:delete-shot-relation",
  V33_SPATIAL_CHECK_SHOT_RELATIONS: "aivora:v33:spatial:check-shot-relations",
  V33_SPATIAL_GET_MOTION_REVIEW: "aivora:v33:spatial:get-motion-review",
  V33_SPATIAL_LIST_MOTION_REVIEWS: "aivora:v33:spatial:list-motion-reviews",
  V33_SPATIAL_SAVE_MOTION_REVIEW: "aivora:v33:spatial:save-motion-review",
  V33_SPATIAL_EVALUATE_MOTION_OVERLAY: "aivora:v33:spatial:evaluate-motion-overlay",
} as const;

export type V33SpatialShotRelationsCheckResult = {
  relations: ShotRelation[];
  items: SpatialCheckItem[];
  status: SpatialCheckStatus;
};

export interface V33SpatialDesktopApi {
  v33SpatialGetSceneProfile(input: {
    projectId: string;
    sceneId: string;
  }): Promise<SceneSpatialProfile | null>;
  v33SpatialListSceneProfiles(input: {
    projectId: string;
  }): Promise<SceneSpatialProfile[]>;
  v33SpatialSaveSceneProfile(
    input: SaveSceneSpatialProfileInput,
  ): Promise<SceneSpatialProfile>;
  v33SpatialReviewSceneContinuity(input: {
    projectId: string;
    sceneId: string;
  }): Promise<SceneSpatialReviewReport>;

  v33SpatialListShotRelations(input: {
    projectId: string;
    shotId?: string;
    episodeId?: string;
  }): Promise<ShotRelation[]>;
  v33SpatialSaveShotRelation(
    input: SaveShotRelationInput,
  ): Promise<ShotRelation>;
  v33SpatialDeleteShotRelation(input: {
    projectId: string;
    relationId: string;
  }): Promise<{ deleted: boolean }>;
  v33SpatialCheckShotRelations(input: {
    projectId: string;
    shotId?: string;
    episodeId?: string;
  }): Promise<V33SpatialShotRelationsCheckResult>;

  v33SpatialGetMotionReview(input: {
    projectId: string;
    shotId: string;
  }): Promise<ShotMotionReview | null>;
  v33SpatialListMotionReviews(input: {
    projectId: string;
  }): Promise<ShotMotionReview[]>;
  v33SpatialSaveMotionReview(
    input: SaveShotMotionReviewInput,
  ): Promise<ShotMotionReview>;
  v33SpatialEvaluateMotionOverlay(input: {
    projectId: string;
    shotId: string;
  }): Promise<{ review: ShotMotionReview | null; decision: MotionOverlayDecision }>;
}

export const V33_SPATIAL_INVOKE_SPEC: {
  [K in keyof V33SpatialDesktopApi]: (typeof V33_SPATIAL_IPC_CHANNELS)[keyof typeof V33_SPATIAL_IPC_CHANNELS];
} = {
  v33SpatialGetSceneProfile: V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_GET_SCENE_PROFILE,
  v33SpatialListSceneProfiles: V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_LIST_SCENE_PROFILES,
  v33SpatialSaveSceneProfile: V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_SAVE_SCENE_PROFILE,
  v33SpatialReviewSceneContinuity: V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_REVIEW_SCENE_CONTINUITY,
  v33SpatialListShotRelations: V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_LIST_SHOT_RELATIONS,
  v33SpatialSaveShotRelation: V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_SAVE_SHOT_RELATION,
  v33SpatialDeleteShotRelation: V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_DELETE_SHOT_RELATION,
  v33SpatialCheckShotRelations: V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_CHECK_SHOT_RELATIONS,
  v33SpatialGetMotionReview: V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_GET_MOTION_REVIEW,
  v33SpatialListMotionReviews: V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_LIST_MOTION_REVIEWS,
  v33SpatialSaveMotionReview: V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_SAVE_MOTION_REVIEW,
  v33SpatialEvaluateMotionOverlay: V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_EVALUATE_MOTION_OVERLAY,
};
