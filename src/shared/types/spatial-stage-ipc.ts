import type { ProjectWorkspace } from "./domain";
import type {
  ShotSpatialBlocking,
  SpatialBackdropMode,
} from "./spatial-stage";

export type BakeShotSpatialStageInput = {
  projectId: string;
  shotId: string;
  blocking: ShotSpatialBlocking;
  fps: number;
  framesDataUrls: string[];
  firstFrameDataUrl: string;
  lastFrameDataUrl: string;
  bindReferenceVideo: boolean;
  bindFirstFrameTake: boolean;
  bindEndFrame: boolean;
};

export type BakeShotSpatialStageResult = {
  ok: boolean;
  bakedRefVideoPath?: string | null;
  bakedFirstFramePath?: string | null;
  bakedLastFramePath?: string | null;
  workspace?: ProjectWorkspace;
  message: string;
};

export type ImportSceneSpatialWorldInput = {
  projectId: string;
  assetId: string;
  sourceFilePath?: string;
};

export type ImportSceneSpatialWorldResult = {
  ok: boolean;
  worldAssetPath?: string;
  backdropMode?: SpatialBackdropMode;
  workspace?: ProjectWorkspace;
  message: string;
};

/**
 * Pure zero-dependency IPC channel constants for 3D Spatial Stage.
 * Safe to import inside Electron's sandboxed preload script (NO runtime `zod` or Node imports).
 */
export const SPATIAL_STAGE_IPC_CHANNELS = {
  SPATIAL_STAGE_BAKE_SHOT: "aivora:spatial-stage:bake-shot",
  SPATIAL_STAGE_IMPORT_WORLD: "aivora:spatial-stage:import-world",
} as const;

export type SpatialStageDesktopApi = {
  bakeShotSpatialStage: (
    input: BakeShotSpatialStageInput,
  ) => Promise<BakeShotSpatialStageResult>;
  importSceneSpatialWorld: (
    input: ImportSceneSpatialWorldInput,
  ) => Promise<ImportSceneSpatialWorldResult>;
};
