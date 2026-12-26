import { z } from "zod";
import { VisualSpecSnapshotSchema, VisualSpecVersionSchema } from "./visual-spec";
import { SPEECH_STYLE_MAX } from "../speech-style";
import { ShotPerformanceSheetSchema } from "./performance-sheet";
import { SceneSpatialWorldSchema, ShotSpatialBlockingSchema } from "./spatial-stage";
import {
  ColorGradePresetSchema,
  ShotColorGradeOverrideSchema,
  ShotImpactFxSchema,
  ShotPlaybackRateSchema,
  ShotReframeSchema,
} from "./v24-cinematics";
import {
  AssetVariantSchema, AssetVoiceProfileSchema, DialogueTurnSchema, ShotAudioModeSchema,
  ShotContinuityPlanSchema, ShotFrameCadenceSchema, ShotModelOverrideSchema, ShotSeamStateSchema,
} from "./v3-production";
export {
  AssetVariantSchema, AssetVoiceProfileSchema, DialogueTurnSchema, ShotAudioModeSchema,
  ShotContinuityPlanSchema, ShotFrameCadenceSchema, ShotModelOverrideSchema, ShotSeamStateSchema,
  type AssetVariant, type AssetVoiceProfile, type DialogueTurn, type ShotAudioMode,
  type ShotContinuityPlan, type ShotFrameCadence, type ShotModelOverride, type ShotSeamState,
} from "./v3-production";
export {
  ColorGradePresetSchema,
  ShotColorGradeOverrideSchema,
  ShotImpactFxSchema,
  ShotPlaybackRateSchema,
  ShotReframeSchema,
  type ColorGradePreset,
  type ShotColorGradeOverride,
  type ShotImpactFx,
  type ShotPlaybackRate,
  type ShotReframe,
} from "./v24-cinematics";
export const AspectRatioSchema = z.enum(["16:9", "9:16"]);
export type AspectRatio = z.infer<typeof AspectRatioSchema>;
export const StageIdSchema = z.enum(["script", "cast", "storyboard", "editor", "delivery"]);
export type StageId = z.infer<typeof StageIdSchema>;
export const AssetKindSchema = z.enum(["character", "scene", "prop", "voice", "music"]);
export type AssetKind = z.infer<typeof AssetKindSchema>;
export const TakeKindSchema = z.enum(["image", "video", "speech"]);
export type TakeKind = z.infer<typeof TakeKindSchema>;
export const JobStatusSchema = z.enum([
  "awaiting_confirm",
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "unknown",
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;
export const ShotScaleSchema = z.enum(["远景", "全景", "中景", "近景", "特写"]);
export type ShotScale = z.infer<typeof ShotScaleSchema>;
export const CameraMoveSchema = z.enum(["固定", "缓推", "缓拉", "横摇", "跟拍", "微摇"]);
export type CameraMove = z.infer<typeof CameraMoveSchema>;

export const SubtitleStyleSchema = z.enum(["white", "yellow", "bar", "variety", "karaoke"]);
export type SubtitleStyle = z.infer<typeof SubtitleStyleSchema>;

export const SpeakerStatusSchema = z.enum(["none", "confirmed", "unconfirmed"]);
export type SpeakerStatus = z.infer<typeof SpeakerStatusSchema>;

export const VideoPlanModeSchema = z.enum(["paid_video", "still_motion", "skip"]);
export type VideoPlanMode = z.infer<typeof VideoPlanModeSchema>;

export const VideoGenModeSchema = z.enum(["first_frame", "first_last", "multimodal_ref"]);
export type VideoGenMode = z.infer<typeof VideoGenModeSchema>;

export const ShotSeamTypeSchema = z.enum(["cut", "tail_match", "dissolve", "dip_to_black"]);
export type ShotSeamType = z.infer<typeof ShotSeamTypeSchema>;

export const SeamSfxKindSchema = z.enum(["none", "whoosh", "hit", "riser", "chime"]);
export type SeamSfxKind = z.infer<typeof SeamSfxKindSchema>;

export const AmbiencePresetSchema = z.enum([
  "none",
  "rain_night",
  "night_wind",
  "ancient_street",
  "indoor_room",
  "tension_drone",
]);
export type AmbiencePreset = z.infer<typeof AmbiencePresetSchema>;

export const ActionSfxKindSchema = z.enum([
  "door",
  "thunder",
  "sword",
  "footstep",
  "heartbeat",
  "impact",
]);
export type ActionSfxKind = z.infer<typeof ActionSfxKindSchema>;

export const TimedVisualReviewSchema = z.object({ takeId: z.string().min(1), mediaSha256: z.string().nullable(), snapshot: z.string().min(1) });

export const ShotActionSfxSchema = z.object({
  id: z.string().min(1),
  kind: ActionSfxKindSchema,
  offsetSec: z.number().min(0).max(30).default(0.4),
  volumeDb: z.number().min(-30).max(0).default(-10),
  visualReview: TimedVisualReviewSchema.optional(),
});
export type ShotActionSfx = z.infer<typeof ShotActionSfxSchema>;

export const OverlayPresetSchema = z.enum([
  "system_panel",
  "character_card",
  "chapter_title",
  "cliffhanger_outro",
]);
export type OverlayPreset = z.infer<typeof OverlayPresetSchema>;

export const ShotOverlayCardSchema = z.object({
  preset: OverlayPresetSchema,
  title: z.string().trim().min(1).max(60),
  subtitle: z.string().trim().max(120).default(""),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default("#38bdf8"),
  startSec: z.number().min(0).max(30).default(0.2),
  durationSec: z.number().min(0.6).max(15).default(2.4),
  visualReview: TimedVisualReviewSchema.optional(),
});
export type ShotOverlayCard = z.infer<typeof ShotOverlayCardSchema>;

export const EpisodeBgmCueSchema = z.object({
  id: z.string().min(1),
  startShotIndex: z.number().int().min(0),
  endShotIndex: z.number().int().min(0),
  assetId: z.string().nullable().default(null),
  mood: z.string().max(40).default(""),
  startOffsetSec: z.number().min(0).max(600).default(0),
  volumeDb: z.number().min(-36).max(6).default(-14),
  fadeInSec: z.number().min(0).max(5).default(0.8),
  fadeOutSec: z.number().min(0).max(5).default(1.5),
});
export type EpisodeBgmCue = z.infer<typeof EpisodeBgmCueSchema>;

export const SourceSpanSchema = z.object({
  paragraphStart: z.number().int().min(0),
  paragraphEnd: z.number().int().min(0),
  charStart: z.number().int().min(0).optional(),
  charEnd: z.number().int().min(0).optional(),
});
export type SourceSpan = z.infer<typeof SourceSpanSchema>;

export const SourceAnchorSchema = z.object({
  paragraphIndex: z.number().int().min(0),
  excerpt: z.string().max(400),
});
export type SourceAnchor = z.infer<typeof SourceAnchorSchema>;

export const ProjectSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120),
  dirPath: z.string().min(1),
  aspectRatio: AspectRatioSchema,
  stylePreset: z.string().max(120),
  coverAssetPath: z.string().nullable(),
  episodeCount: z.number().int().min(0),
  shotCount: z.number().int().min(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

export const ProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120),
  aspectRatio: AspectRatioSchema.default("16:9"),
  stylePreset: z.string().max(120).default("胶片电影感 · 温暖写实"),
  coverAssetPath: z.string().nullable().default(null),
  subtitleStyle: SubtitleStyleSchema.default("white"),
  loudnessNormalize: z.boolean().default(true),
  bgmAssetId: z.string().nullable().default(null),
  bgmVolumeDb: z.number().min(-36).max(6).default(-14),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const EpisodeSubtitleCueSchema = z.object({
  id: z.string().min(1),
  startSec: z.number().min(0).max(7200),
  endSec: z.number().min(0).max(7200),
  text: z.string().min(1).max(400),
  speaker: z.string().max(60).optional(),
});
export type EpisodeSubtitleCue = z.infer<typeof EpisodeSubtitleCueSchema>;

export const EpisodeSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  orderIndex: z.number().int().min(0),
  title: z.string().min(1).max(120),
  scriptText: z.string(),
  contentMode: z.enum(["legacy", "idea", "script"]).optional(),
  adaptationSourceText: z.string().nullable().optional(),
  appliedScriptDigest: z.string().nullable().optional(),
  sourceAnchors: z.array(SourceAnchorSchema).default([]),
  bgmCues: z.array(EpisodeBgmCueSchema).optional(),
  ambiencePreset: AmbiencePresetSchema.optional(),
  ambienceVolumeDb: z.number().min(-42).max(-6).optional(),
  colorGradePreset: ColorGradePresetSchema.optional(),
  subtitleCues: z.array(EpisodeSubtitleCueSchema).max(2000).optional(),
  /** Saved cut digest; `clock-fixed` is explicit, null/missing is legacy and unverified. */
  subtitleCutDigest: z.string().nullable().optional(),
  updatedAt: z.string(),
});
export type Episode = z.infer<typeof EpisodeSchema>;

export const AssetSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  kind: AssetKindSchema,
  name: z.string().min(1).max(120),
  description: z.string().default(""),
  lightingNotes: z.string().max(400).optional(),
  spatialWorld: SceneSpatialWorldSchema.nullable().optional(),
  mediaPath: z.string().nullable().default(null),
  mediaSha256: z.string().nullable().default(null),
  candidatePaths: z.array(z.string()).default([]),
  lockedRef: z.boolean().default(false),
  voiceId: z.string().nullable().default(null),
  variants: z.array(AssetVariantSchema).optional(),
  voiceProfile: AssetVoiceProfileSchema.nullable().optional(),
  updatedAt: z.string(),
});
export type Asset = z.infer<typeof AssetSchema>;

export const SceneSchema = z.object({
  id: z.string().min(1),
  episodeId: z.string().min(1),
  orderIndex: z.number().int().min(0),
  title: z.string().min(1).max(120),
  locationAssetId: z.string().nullable().default(null),
  locationZoneId: z.string().trim().max(80).nullable().optional(),
  locationZoneLabel: z.string().trim().max(80).optional(),
  sceneReferenceAssetIds: z.array(z.string()).optional(),
  summary: z.string().default(""),
  paragraphStart: z.number().int().min(0).default(0),
  paragraphEnd: z.number().int().min(0).default(0),
  sourceAnchor: z.string().nullable().optional(),
});
export type Scene = z.infer<typeof SceneSchema>;

export const TakeSchema = z.object({
  id: z.string().min(1),
  shotId: z.string().min(1),
  kind: TakeKindSchema,
  versionNumber: z.number().int().min(1),
  mediaPath: z.string().min(1),
  visualSpecSnapshot: VisualSpecSnapshotSchema.nullable().optional(),
  mediaSha256: z.string().nullable().default(null),
  promptSnapshot: z.string().default(""),
  providerInfo: z.string().default(""),
  isSelected: z.boolean().default(false),
  durationSec: z.number().positive().nullable().default(null),
  jobId: z.string().nullable().optional(),
  rating: z.number().int().min(0).max(5).optional(),
  favorite: z.boolean().optional(),
  rejected: z.boolean().optional(),
  hasAudio: z.boolean().nullable().optional(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
  createdAt: z.string(),
});
export type Take = z.infer<typeof TakeSchema>;

export const ShotTimedCueSchema = z.object({
  startSec: z.number().min(0).max(600),
  endSec: z.number().min(0).max(600),
  text: z.string().min(1).max(400),
});
export type ShotTimedCue = z.infer<typeof ShotTimedCueSchema>;

export const SubtitleAlignmentStatusSchema = z.enum(["aligned", "needs_review"]);
export type SubtitleAlignmentStatus = z.infer<typeof SubtitleAlignmentStatusSchema>;

export const PreservedNativeAudioSchema = z.object({
  mediaPath: z.string().min(1),
  mediaSha256: z.string().min(1),
  sourceTakeId: z.string().nullable().optional(),
  sourceVersionNumber: z.number().int().min(0).optional(),
  trimInSec: z.number().min(0).max(600).default(0),
  trimOutSec: z.number().min(0).max(600).default(0),
  offsetSec: z.number().min(0).max(600).default(0),
  playbackRate: z.number().min(0.5).max(2).default(1),
  gainDb: z.number().min(-60).max(12).default(0),
  capturedDialogue: z.string().default(""),
});
export type PreservedNativeAudio = z.infer<typeof PreservedNativeAudioSchema>;

export const ShotSchema = z.object({
  id: z.string().min(1),
  sceneId: z.string().min(1),
  episodeId: z.string().min(1),
  orderIndex: z.number().int().min(0),
  title: z.string().min(1).max(120),
  scale: ShotScaleSchema.default("中景"),
  cameraMove: CameraMoveSchema.default("固定"),
  durationSec: z.number().min(0.5).max(30).default(3),
  trimInSec: z.number().min(0).max(60).default(0),
  trimOutSec: z.number().min(0).max(60).default(0),
  speechOffsetSec: z.number().min(0).max(600).optional(),
  speechTrimEndSec: z.number().min(0).max(600).nullable().optional(),
  visualPrompt: z.string().default(""),
  negativePrompt: z.string().default(""),
  dialogue: z.string().default(""),
  speechStyle: z.string().max(SPEECH_STYLE_MAX).optional(),
  speaker: z.string().default(""),
  speakerAssetId: z.string().nullable().default(null),
  speakerStatus: SpeakerStatusSchema.default("none"),
  subtitle: z.string().default(""),
  dialogueCues: z.array(ShotTimedCueSchema).max(64).optional(),
  dialogueTurns: z.array(DialogueTurnSchema).max(16).optional(),
  assetVariantMap: z.record(z.string(), z.string()).optional(),
  modelOverride: ShotModelOverrideSchema.nullable().optional(),
  subtitleAlignmentStatus: SubtitleAlignmentStatusSchema.optional(),
  sourceSpan: SourceSpanSchema.nullable().default(null),
  sourceAnchor: z.string().nullable().optional(),
  keyBeat: z.boolean().default(false),
  keyBeatReason: z.string().default(""),
  videoPlanMode: VideoPlanModeSchema.default("paid_video"),
  videoGenMode: VideoGenModeSchema.optional(),
  endFrameMediaPath: z.string().nullable().optional(),
  referenceVideoPath: z.string().nullable().optional(),
  nativeAudioEnabled: z.boolean().optional(),
  preservedNativeAudio: PreservedNativeAudioSchema.nullable().optional(),
  seamTransitionType: ShotSeamTypeSchema.optional(),
  seamTransitionSec: z.number().min(0.3).max(0.8).optional(),
  audioJcutSec: z.number().min(-0.8).max(0.8).optional(),
  seamSfxType: SeamSfxKindSchema.optional(),
  seamSfxVolumeDb: z.number().min(-30).max(0).optional(),
  actionSfxCues: z.array(ShotActionSfxSchema).max(8).optional(),
  overlayCard: ShotOverlayCardSchema.nullable().optional(),
  playbackRate: ShotPlaybackRateSchema.optional(),
  freezeTailSec: z.number().min(0).max(3).optional(),
  impactFx: ShotImpactFxSchema.optional(),
  colorGradePreset: ShotColorGradeOverrideSchema.optional(),
  reframe: ShotReframeSchema.nullable().optional(),
  performanceSheet: ShotPerformanceSheetSchema.nullable().optional(),
  continuityPlan: ShotContinuityPlanSchema.nullable().optional(),
  seamState: ShotSeamStateSchema.nullable().optional(),
  audioMode: ShotAudioModeSchema.optional(),
  spatialBlocking: ShotSpatialBlockingSchema.nullable().optional(),
  characterAssetIds: z.array(z.string()).default([]),
  propAssetIds: z.array(z.string()).optional(),
  requiredRefAssetIds: z.array(z.string()).optional(),
  selectedImageTakeId: z.string().nullable().default(null),
  selectedVideoTakeId: z.string().nullable().default(null),
  selectedSpeechTakeId: z.string().nullable().default(null),
  locked: z.boolean().optional(), frameCadence: ShotFrameCadenceSchema.optional(), visibleTextConstraint: z.string().max(240).optional(),
  updatedAt: z.string(),
});
export type Shot = z.infer<typeof ShotSchema>;

export const JobSchema = z.object({
  id: z.string().min(1), projectId: z.string().min(1), shotId: z.string().nullable().default(null),
  kind: z.enum(["director_split", "image", "video", "speech", "export", "lipsync", "visual_qc"]),
  status: JobStatusSchema, idempotencyKey: z.string().min(1), inputSha256: z.string().min(1),
  providerSnapshot: z.string().default(""), remoteTaskId: z.string().nullable().default(null),
  summaryText: z.string().default(""), errorMessage: z.string().nullable().default(null),
  progress: z.number().min(0).max(100).default(0), createdAt: z.string(), updatedAt: z.string(),
});
export type Job = z.infer<typeof JobSchema>;

export const FormalDeliveryRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  episodeId: z.string().min(1),
  snapshotDigest: z.string().min(1),
  exportMode: z.enum(["formal", "preview"]),
  status: z.enum(["publishing", "published", "aborted"]),
  outputPath: z.string(),
  outputSha256: z.string(),
  contentQcOk: z.boolean(),
  techQcOk: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FormalDeliveryRecord = z.infer<typeof FormalDeliveryRecordSchema>;

export const ProjectWorkspaceSchema = z.object({
  project: ProjectSchema,
  dirPath: z.string(),
  readOnlyReason: z.string().optional(),
  archiveRecoveryWarnings: z.array(z.string()).optional(),
  archiveRescue: z.boolean().optional(),
  visualSpecs: z.array(VisualSpecVersionSchema).optional(),
  episodes: z.array(EpisodeSchema),
  assets: z.array(AssetSchema),
  scenes: z.array(SceneSchema),
  shots: z.array(ShotSchema),
  takes: z.array(TakeSchema),
  jobs: z.array(JobSchema),
  deliveryRecords: z.array(FormalDeliveryRecordSchema).optional(),
  signedOffEpisodeDigests: z.record(z.string()).optional(),
  dialogueAdaptationApprovals: z.record(z.string()).optional(),
  firstFrameCriticalReviews: z.record(z.string()).optional(),
  motionReviews: z.record(z.object({ takeId: z.string(), mediaSha256: z.string(), basis: z.string(), sourceMotion: z.enum(["unknown", "still", "moving"]), primary: z.enum(["source", "post"]), overlayApproved: z.boolean(), reviewedAt: z.string() })).optional(),
});
export type ProjectWorkspace = z.infer<typeof ProjectWorkspaceSchema>;

export const CreateProjectInputSchema = z.object({
  name: z.string().trim().min(1, "请输入作品名称").max(100),
  aspectRatio: AspectRatioSchema.default("16:9"),
  stylePreset: z.string().trim().max(120).optional(),
  initialScript: z.string().optional(),
  contentMode: z.enum(["idea", "script"]).optional(),
});
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>;

export const UpdateEpisodeInputSchema = z.object({
  projectId: z.string().min(1),
  episodeId: z.string().min(1),
  title: z.string().trim().min(1).max(120).optional(),
  scriptText: z.string().optional(),
  contentMode: z.enum(["idea", "script"]).optional(),
  expectedScriptText: z.string().optional(),
  adoptAdaptation: z.object({ expectedSourceText: z.string().nullable() }).optional(),
  sourceAnchors: z.array(SourceAnchorSchema).optional(),
});
export type UpdateEpisodeInput = z.infer<typeof UpdateEpisodeInputSchema>;

export const UpdateShotInputSchema = z.object({
  projectId: z.string().min(1),
  shotId: z.string().min(1),
  title: z.string().trim().min(1).max(120).optional(),
  scale: ShotScaleSchema.optional(),
  cameraMove: CameraMoveSchema.optional(),
  durationSec: z.number().min(0.5).max(30).optional(),
  trimInSec: z.number().min(0).max(60).optional(),
  trimOutSec: z.number().min(0).max(60).optional(),
  speechOffsetSec: z.number().min(0).max(600).optional(),
  speechTrimEndSec: z.number().min(0).max(600).nullable().optional(),
  visualPrompt: z.string().optional(),
  negativePrompt: z.string().optional(),
  dialogue: z.string().optional(),
  speechStyle: z.string().max(SPEECH_STYLE_MAX).optional(),
  speaker: z.string().optional(),
  speakerAssetId: z.string().nullable().optional(),
  speakerStatus: SpeakerStatusSchema.optional(),
  subtitle: z.string().optional(),
  dialogueCues: z.array(ShotTimedCueSchema).max(64).optional(),
  subtitleAlignmentStatus: SubtitleAlignmentStatusSchema.optional(),
  sourceSpan: SourceSpanSchema.nullable().optional(),
  keyBeat: z.boolean().optional(),
  keyBeatReason: z.string().optional(),
  videoPlanMode: VideoPlanModeSchema.optional(),
  videoGenMode: VideoGenModeSchema.optional(),
  endFrameMediaPath: z.string().nullable().optional(),
  referenceVideoPath: z.string().nullable().optional(),
  nativeAudioEnabled: z.boolean().optional(),
  preservedNativeAudio: PreservedNativeAudioSchema.nullable().optional(),
  seamTransitionType: ShotSeamTypeSchema.optional(),
  seamTransitionSec: z.number().min(0.3).max(0.8).optional(),
  audioJcutSec: z.number().min(-0.8).max(0.8).optional(),
  seamSfxType: SeamSfxKindSchema.optional(),
  seamSfxVolumeDb: z.number().min(-30).max(0).optional(),
  actionSfxCues: z.array(ShotActionSfxSchema).max(8).optional(),
  overlayCard: ShotOverlayCardSchema.nullable().optional(),
  playbackRate: ShotPlaybackRateSchema.optional(),
  freezeTailSec: z.number().min(0).max(3).optional(),
  impactFx: ShotImpactFxSchema.optional(),
  colorGradePreset: ShotColorGradeOverrideSchema.optional(),
  reframe: ShotReframeSchema.nullable().optional(),
  performanceSheet: ShotPerformanceSheetSchema.nullable().optional(),
  continuityPlan: ShotContinuityPlanSchema.nullable().optional(), seamState: ShotSeamStateSchema.nullable().optional(), audioMode: ShotAudioModeSchema.optional(),
  spatialBlocking: ShotSpatialBlockingSchema.nullable().optional(),
  characterAssetIds: z.array(z.string()).optional(),
  propAssetIds: z.array(z.string()).optional(),
  requiredRefAssetIds: z.array(z.string()).optional(),
  selectedImageTakeId: z.string().nullable().optional(), selectedVideoTakeId: z.string().nullable().optional(), selectedSpeechTakeId: z.string().nullable().optional(),
  dialogueTurns: z.array(DialogueTurnSchema).max(24).optional(), assetVariantMap: z.record(z.string(), z.string()).optional(), modelOverride: ShotModelOverrideSchema.nullable().optional(),
  locked: z.boolean().optional(), frameCadence: ShotFrameCadenceSchema.optional(), visibleTextConstraint: z.string().max(240).optional(),
});
export type UpdateShotInput = z.infer<typeof UpdateShotInputSchema>;
export const UpdateAssetInputSchema = z.object({
  projectId: z.string().min(1), assetId: z.string().min(1), name: z.string().trim().min(1).max(120).optional(),
  description: z.string().optional(), lightingNotes: z.string().max(400).optional(),
  spatialWorld: SceneSpatialWorldSchema.nullable().optional(), voiceId: z.string().nullable().optional(), lockedRef: z.boolean().optional(),
  variants: z.array(AssetVariantSchema).max(24).optional(), voiceProfile: AssetVoiceProfileSchema.nullable().optional(),
});
export type UpdateAssetInput = z.infer<typeof UpdateAssetInputSchema>;

export const UpdateProjectSettingsInputSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().trim().min(1).max(120).optional(),
  aspectRatio: AspectRatioSchema.optional(),
  stylePreset: z.string().max(120).optional(),
  subtitleStyle: SubtitleStyleSchema.optional(),
  loudnessNormalize: z.boolean().optional(),
  bgmAssetId: z.string().nullable().optional(),
  bgmVolumeDb: z.number().min(-36).max(6).optional(),
});
export type UpdateProjectSettingsInput = z.infer<typeof UpdateProjectSettingsInputSchema>;
