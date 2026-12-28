import { z } from "zod";

export const SpatialTerrainPresetSchema = z.enum([
  "flat",
  "bridge",
  "pier",
  "indoor_room",
  "alley",
  "cave",
  "ridge",
  "riverbank",
]);
export type SpatialTerrainPreset = z.infer<typeof SpatialTerrainPresetSchema>;

export const SPATIAL_TERRAIN_LABELS: Record<SpatialTerrainPreset, string> = {
  flat: "标准平地舞台",
  bridge: "断桥 / 拱桥水面",
  pier: "露天码头 / 栈桥渡船",
  indoor_room: "室内房间 / 门窗桌案",
  alley: "古风街巷 / 纵深长廊",
  cave: "幽暗洞窟 / 石窟穹顶",
  ridge: "山脊崖壁 / 高低台",
  riverbank: "河滩卵石 / 水岸坡",
};

export const SpatialBackdropModeSchema = z.enum([
  "card_25d",
  "depth_mesh",
  "gaussian_splat",
  "glb_model",
]);
export type SpatialBackdropMode = z.infer<typeof SpatialBackdropModeSchema>;

export const SPATIAL_BACKDROP_LABELS: Record<SpatialBackdropMode, string> = {
  card_25d: "2.5D 弧形立体场景板",
  depth_mesh: "单图深度浮雕网格（简化预览）",
  gaussian_splat: "简化点云预览 (.ply/.splat)",
  glb_model: "3D 网格场景模型 (.glb / 内嵌 .gltf)",
};

export const SpatialRenderPassSchema = z.enum([
  "clay_color",
  "depth",
  "openpose",
  "canny",
  "backdrop_composite",
]);
export type SpatialRenderPass = z.infer<typeof SpatialRenderPassSchema>;

export const SPATIAL_RENDER_PASS_LABELS: Record<SpatialRenderPass, string> = {
  clay_color: "灰盒白模 + 角色立牌（推荐多参考运镜）",
  depth: "Z-Depth 深度引导（推荐 ComfyUI / Depth）",
  openpose: "OpenPose 18关节彩色骨架（推荐 ControlNet 动作控骨）",
  canny: "Canny 边缘结构线稿（推荐 ControlNet 轮廓控图）",
  backdrop_composite: "场景背景 + 走位合成（直观构图垫图）",
};

export const SpatialActorPoseSchema = z.enum([
  "idle",
  "walk",
  "charge",
  "cast_spell",
  "slash",
  "fly",
  "sit",
  "prone",
]);
export type SpatialActorPose = z.infer<typeof SpatialActorPoseSchema>;

export const SPATIAL_ACTOR_POSE_LABELS: Record<SpatialActorPose, string> = {
  idle: "伫立对峙",
  walk: "迈步走位",
  charge: "疾冲突进",
  cast_spell: "掐诀施法",
  slash: "挥剑斩击",
  fly: "凌空飞掠 / 浮空",
  sit: "盘坐 / 坐姿",
  prone: "倒地 / 伏卧",
};

export const SpatialPropKindSchema = z.enum(["none", "sword", "lantern", "scroll"]);
export type SpatialPropKind = z.infer<typeof SpatialPropKindSchema>;

export const SPATIAL_PROP_LABELS: Record<SpatialPropKind, string> = {
  none: "无手持物",
  sword: "长剑 / 法剑",
  lantern: "灯笼 / 提灯",
  scroll: "书卷 / 信物",
};

export const Vec3TupleSchema = z.tuple([
  z.number().min(-60).max(60),
  z.number().min(-20).max(40),
  z.number().min(-60).max(60),
]);
export type Vec3Tuple = z.infer<typeof Vec3TupleSchema>;

export const SpatialCameraPoseSchema = z.object({
  position: Vec3TupleSchema,
  target: Vec3TupleSchema,
  fovDeg: z.number().min(8).max(95).default(45),
});
export type SpatialCameraPose = z.infer<typeof SpatialCameraPoseSchema>;

export const SpatialCameraBookmarkSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().trim().min(1).max(60),
  pose: SpatialCameraPoseSchema,
});
export type SpatialCameraBookmark = z.infer<typeof SpatialCameraBookmarkSchema>;

export const SceneSpatialWorldSchema = z.object({
  terrainPreset: SpatialTerrainPresetSchema.default("flat"),
  backdropMode: SpatialBackdropModeSchema.default("card_25d"),
  worldAssetPath: z.string().nullable().default(null),
  depthReliefScale: z.number().min(0).max(4).default(1.2),
  lightAzimuthDeg: z.number().min(-180).max(180).default(-45),
  lightElevationDeg: z.number().min(5).max(85).default(42),
  cameraBookmarks: z.array(SpatialCameraBookmarkSchema).max(24).default([]),
  candidates: z.array(z.object({ mediaPath: z.string(), sourcePath: z.string(), sourceSha256: z.string(), modelId: z.string(), backdropMode: SpatialBackdropModeSchema, createdAt: z.string() })).optional(),
  updatedAt: z.string().optional(),
});
export type SceneSpatialWorld = z.infer<typeof SceneSpatialWorldSchema>;

export const SpatialActorTrackSchema = z.object({
  assetId: z.string().min(1),
  label: z.string().trim().min(1).max(60),
  colorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#38bdf8"),
  startPos: Vec3TupleSchema,
  endPos: Vec3TupleSchema,
  yawDeg: z.number().min(-360).max(360).default(90),
  actionPose: SpatialActorPoseSchema.default("idle"),
  propKind: SpatialPropKindSchema.default("none"),
});
export type SpatialActorTrack = z.infer<typeof SpatialActorTrackSchema>;

export const COMPOSITION_TRIAL_LABEL = "[3D预演垫图] 仅构图试验";

export const ShotSpatialBlockingSchema = z.object({
  terrainPreset: SpatialTerrainPresetSchema.default("flat"),
  renderPass: SpatialRenderPassSchema.default("clay_color"),
  actors: z.array(SpatialActorTrackSchema).max(8).default([]),
  cameraStart: SpatialCameraPoseSchema,
  cameraEnd: SpatialCameraPoseSchema,
  lightAzimuthDeg: z.number().min(-180).max(180).default(-45),
  lightElevationDeg: z.number().min(5).max(85).default(42),
  bakedRefVideoPath: z.string().nullable().default(null),
  bakedFirstFramePath: z.string().nullable().default(null),
  bakedLastFramePath: z.string().nullable().default(null),
  compositionTrialSha256: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  bakedContextDigest: z.string().nullable().optional(),
  bakedDigest: z.string().nullable().default(null),
  updatedAt: z.string().optional(),
});
export type ShotSpatialBlocking = z.infer<typeof ShotSpatialBlockingSchema>;

export type {
  BakeShotSpatialStageInput,
  BakeShotSpatialStageResult,
  ImportSceneSpatialWorldInput,
  ImportSceneSpatialWorldResult,
  SpatialStageDesktopApi,
} from "./spatial-stage-ipc";
