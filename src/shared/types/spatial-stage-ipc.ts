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

export type GenerateSceneSpatialWorldInput = {
  projectId: string;
  assetId: string;
  /** depth = 真深度图（浮雕）；mesh = 单图转 3D 主体 .glb */
  mode: "depth" | "mesh";
  approvalId?: string;
};

export type PrepareSceneSpatialWorldResult = {
  ok: boolean; message: string; approvalId?: string; providerLabel?: string; modelId?: string;
  quotedCents?: number; sourceSha256?: string;
};

export type GenerateSceneSpatialWorldResult = {
  ok: boolean;
  worldAssetPath?: string;
  backdropMode?: SpatialBackdropMode;
  remoteTaskId?: string;
  providerLabel?: string;
  /** 计费提交状态未知：绝不自动重试 */
  ambiguous?: boolean;
  candidateOnly?: boolean;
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
  SPATIAL_STAGE_GENERATE_WORLD: "aivora:spatial-stage:generate-world",
  SPATIAL_STAGE_PREPARE_WORLD: "aivora:spatial-stage:prepare-world",
} as const;

export type SpatialStageDesktopApi = {
  bakeShotSpatialStage: (
    input: BakeShotSpatialStageInput,
  ) => Promise<BakeShotSpatialStageResult>;
  importSceneSpatialWorld: (
    input: ImportSceneSpatialWorldInput,
  ) => Promise<ImportSceneSpatialWorldResult>;
  generateSceneSpatialWorld: (
    input: GenerateSceneSpatialWorldInput,
  ) => Promise<GenerateSceneSpatialWorldResult>;
  prepareSceneSpatialWorld: (input: GenerateSceneSpatialWorldInput) => Promise<PrepareSceneSpatialWorldResult>;
};
