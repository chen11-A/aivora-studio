import type { SaveShotMotionReviewInput } from "../../shared/motion-review";
import type { SaveShotRelationInput } from "../../shared/shot-relations";
import type { SaveSceneSpatialProfileInput } from "../../shared/spatial-scene-profile";
import { V33_SPATIAL_IPC_CHANNELS } from "../../shared/types/v33-spatial-ipc";
import { evaluateShotMotionOverlay } from "../media/motion-review-integrity";
import {
  getShotMotionReview,
  listShotMotionReviews,
  saveShotMotionReview,
} from "../storage/motion-review-store";
import {
  getSceneSpatialProfile,
  listSceneSpatialProfiles,
  reviewSceneSpatialProfile,
  saveSceneSpatialProfile,
} from "../storage/scene-spatial-profile-store";
import {
  checkProjectShotRelations,
  deleteShotRelation,
  listShotRelations,
  saveShotRelation,
} from "../storage/shot-relation-store";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";
import type { V33IpcDeps } from "./v33-ipc-deps";

/** Registers v3.3 Spatial area ipcMain handlers via createAuthorizedIpcRegistrar(deps.assertAuthorized). */
export function registerV33SpatialIpcHandlers(deps: V33IpcDeps): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);

  handle(
    V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_GET_SCENE_PROFILE,
    (input: { projectId: string; sceneId: string }) =>
      getSceneSpatialProfile(deps.projects, input.projectId, input.sceneId),
  );

  handle(
    V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_LIST_SCENE_PROFILES,
    (input: { projectId: string }) => listSceneSpatialProfiles(deps.projects, input.projectId),
  );

  handle(
    V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_SAVE_SCENE_PROFILE,
    (input: SaveSceneSpatialProfileInput) => saveSceneSpatialProfile(deps.projects, input),
  );

  handle(
    V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_REVIEW_SCENE_CONTINUITY,
    (input: { projectId: string; sceneId: string }) =>
      reviewSceneSpatialProfile(deps.projects, input),
  );

  handle(
    V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_LIST_SHOT_RELATIONS,
    (input: { projectId: string; shotId?: string; episodeId?: string }) =>
      listShotRelations(deps.projects, input),
  );

  handle(
    V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_SAVE_SHOT_RELATION,
    (input: SaveShotRelationInput) => saveShotRelation(deps.projects, input),
  );

  handle(
    V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_DELETE_SHOT_RELATION,
    (input: { projectId: string; relationId: string }) =>
      deleteShotRelation(deps.projects, input),
  );

  handle(
    V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_CHECK_SHOT_RELATIONS,
    (input: { projectId: string; shotId?: string; episodeId?: string }) =>
      checkProjectShotRelations(deps.projects, input),
  );

  handle(
    V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_GET_MOTION_REVIEW,
    (input: { projectId: string; shotId: string }) =>
      getShotMotionReview(deps.projects, input.projectId, input.shotId),
  );

  handle(
    V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_LIST_MOTION_REVIEWS,
    (input: { projectId: string }) => listShotMotionReviews(deps.projects, input.projectId),
  );

  handle(
    V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_SAVE_MOTION_REVIEW,
    (input: SaveShotMotionReviewInput) => saveShotMotionReview(deps.projects, input),
  );

  handle(
    V33_SPATIAL_IPC_CHANNELS.V33_SPATIAL_EVALUATE_MOTION_OVERLAY,
    (input: { projectId: string; shotId: string }) =>
      evaluateShotMotionOverlay(deps.projects, input),
  );
}
