/** Right-handed world coordinates, metres, +Y up. Each scene has its own original performance axis. */
export type Vec3 = [number, number, number];

export interface PoseKeyframe {
  tick: number;
  position: Vec3;
  /** Authored XYZ Euler radians; interpolate the authored angles, allowing intentional turns beyond 360°. */
  rotation: Vec3;
}

export interface StageObject {
  id: string;
  entityId: string;
  shape: "box" | "capsule" | "sphere";
  size: Vec3;
  keyframes: PoseKeyframe[];
}

export interface CameraKeyframe {
  tick: number;
  position: Vec3;
  target: Vec3;
}

export interface StageCamera {
  id: string;
  name: string;
  /** Vertical field of view, degrees. */
  fov: number;
  keyframes: CameraKeyframe[];
}

export interface StageLandmark {
  id: string;
  name: string;
  position: Vec3;
  size: Vec3;
}

export interface SceneStage {
  sceneId: string;
  durationTick: number;
  objects: StageObject[];
  cameras: StageCamera[];
  landmarks: StageLandmark[];
}

/** Half-open source/performance ranges. A binding does not modify the adopted media or its cut. */
export interface StageBinding {
  clipId: string;
  assetId: string;
  shotId: string;
  sceneId: string;
  cameraId: string;
  sourceInTick: number;
  sourceOutTick: number;
  performanceInTick: number;
  performanceOutTick: number;
}

export interface StageState {
  worlds: SceneStage[];
  bindings: StageBinding[];
}

export type StageCommand =
  | { type: "setSceneStage"; stage: SceneStage; bindings?: StageBinding[] }
  | { type: "setStageBinding"; binding: StageBinding };

export interface SceneSample {
  sceneId: string;
  performanceTick: number;
  objects: (Omit<StageObject, "keyframes"> & Omit<PoseKeyframe, "tick">)[];
  camera: Omit<StageCamera, "keyframes"> & Omit<CameraKeyframe, "tick">;
  landmarks: StageLandmark[];
}

export interface StageFrameSample extends SceneSample {
  clipId: string;
  assetId: string;
  shotId: string;
  sourceTick: number;
  timelineTick: number;
  frame: number;
}
