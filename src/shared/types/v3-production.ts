import { z } from "zod";
import {
  AllowedContinuityChangeSchema,
  SeamVisualReviewSchema,
  ShotContinuitySnapshotSchema,
  UpstreamSeamRefSchema,
} from "./continuity";
import { RouteBindingSchema } from "./provider";
import { SeamContinuationCandidateSchema } from "./seam-continuation";

export const ShotAudioModeSchema = z.enum(["auto", "native_dialogue", "tts_dub", "ambient_plus_vo"]);
export type ShotAudioMode = z.infer<typeof ShotAudioModeSchema>;

export const ShotFrameCadenceSchema = z.enum(["native", "stop_motion_12fps", "stop_motion_8fps"]);
export type ShotFrameCadence = z.infer<typeof ShotFrameCadenceSchema>;

export const DialogueTurnSchema = z.object({
  id: z.string().min(1),
  speaker: z.string().max(80).default(""),
  speakerAssetId: z.string().nullable().optional(),
  text: z.string().max(1000).default(""),
  emotionTag: z.string().max(80).optional(),
  offsetSec: z.number().min(0).max(60).optional(),
  trimEndSec: z.number().min(0).max(60).nullable().optional(),
  speechTakeId: z.string().nullable().optional(),
  isOffScreen: z.boolean().optional(),
});
export type DialogueTurn = z.infer<typeof DialogueTurnSchema>;

export const AssetVariantSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(60),
  description: z.string().max(600).default(""),
  mediaPath: z.string().nullable().default(null),
  mediaSha256: z.string().nullable().default(null),
  locked: z.boolean().optional(),
  baseLookDerived: z.boolean().default(true),
  parentVariantId: z.string().nullable().optional(),
  stateTags: z.array(z.string().trim().min(1).max(24)).max(8).optional(),
  startSceneId: z.string().nullable().optional(),
  startShotOrderIndex: z.number().int().min(0).nullable().optional(),
});
export type AssetVariant = z.infer<typeof AssetVariantSchema>;

export const AssetVoiceProfileSchema = z.object({
  voiceId: z.string().max(160).nullable().optional(),
  providerProtocol: z.string().max(60).nullable().optional(),
  refAudioPath: z.string().nullable().optional(),
  speed: z.number().min(0.5).max(2.0).default(1.0),
  styleNotes: z.string().max(240).default(""),
  pronunciationDict: z.record(z.string(), z.string()).default({}),
});
export type AssetVoiceProfile = z.infer<typeof AssetVoiceProfileSchema>;

export const ShotModelOverrideSchema = z.object({
  image: RouteBindingSchema.nullable().optional(),
  video: RouteBindingSchema.nullable().optional(),
  tts: RouteBindingSchema.nullable().optional(),
  draftQuality: z.boolean().optional(),
});
export type ShotModelOverride = z.infer<typeof ShotModelOverrideSchema>;

export const ShotContinuityPlanSchema = z.object({
  continuityIn: ShotContinuitySnapshotSchema.optional(),
  continuityOut: ShotContinuitySnapshotSchema.optional(),
  allowedChanges: z.array(AllowedContinuityChangeSchema).optional(),
});
export type ShotContinuityPlan = z.infer<typeof ShotContinuityPlanSchema>;

export const ShotVisualQcReportSchema = z.object({
  inputDigest: z.string().optional(),
  firstFrameDHashDistance: z.number().min(0).max(64).nullable().optional(),
  colorShiftScore: z.number().min(0).max(1).nullable().optional(),
  flaggedDrift: z.boolean().default(false),
  issues: z.array(z.string()).default([]),
  summary: z.string().default(""),
  checkedAt: z.string(),
});
export type ShotVisualQcReport = z.infer<typeof ShotVisualQcReportSchema>;

export const ShotSeamStateSchema = z.object({
  upstreamSeam: UpstreamSeamRefSchema.nullable().optional(),
  seamVisualReview: SeamVisualReviewSchema.nullable().optional(),
  seamContinuations: z.array(SeamContinuationCandidateSchema).max(12).optional(),
  visualQcReport: ShotVisualQcReportSchema.nullable().optional(),
});
export type ShotSeamState = z.infer<typeof ShotSeamStateSchema>;

export const ScenePerspectiveCalibrationSchema = z.object({
  vFovDeg: z.number().min(12).max(120),
  pitchDeg: z.number().min(-70).max(70),
  rollDeg: z.number().min(-45).max(45),
  cameraHeightM: z.number().min(0.2).max(20),
  horizonNormY: z.number().min(-0.5).max(1.5),
  updatedAt: z.string(),
});
export type ScenePerspectiveCalibration = z.infer<typeof ScenePerspectiveCalibrationSchema>;

export const HandheldPresetSchema = z.enum(["fluid_head", "breathing", "handheld_cinema", "action_shake"]);
export type HandheldPreset = z.infer<typeof HandheldPresetSchema>;

export const SpatialEasingSchema = z.enum(["linear", "ease_in_out", "ease_out"]);
export type SpatialEasing = z.infer<typeof SpatialEasingSchema>;

export { V3_IPC_CHANNELS } from "./v3-ipc";

