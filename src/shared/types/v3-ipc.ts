import type { ProjectWorkspace } from "./domain";

export type ShotAudioMode = "auto" | "native_dialogue" | "tts_dub" | "ambient_plus_vo";
export type VideoQualityTier = "draft" | "final";

export const V3_IPC_CHANNELS = {
  SYNC_SHOT_DURATIONS_TO_SPEECH: "aivora:v3:sync-durations-to-speech",
  INSPECT_SHOT_VISUALS: "aivora:v3:inspect-shot-visuals",
  RUN_LIPSYNC_JOB: "aivora:v3:run-lipsync",
  RUN_STS_VOICE_SWAP: "aivora:v3:run-sts-voice-swap",
  APPLY_COLOR_MATCH: "aivora:v3:apply-color-match",
  RETAKE_VIDEO_SEGMENT: "aivora:v3:retake-video-segment",
  INPAINT_FIRST_FRAME: "aivora:v3:inpaint-first-frame",
  EXPORT_JIANYING_DRAFT: "aivora:v3:export-jianying-draft",
  EXPORT_SPATIAL_OPEN_PACK: "aivora:v3:export-spatial-open-pack",
  TRANSLATE_EPISODE_SUBTITLES: "aivora:v3:translate-episode-subtitles",
  IMPORT_ASSET_VARIANT_IMAGE: "aivora:v3:import-asset-variant-image",
  CANCEL_RUNNING_JOB: "aivora:v3:cancel-running-job",
  GET_MEDIA_FILMSTRIP: "aivora:v3:get-media-filmstrip",
} as const;

export type AudioFirstSyncShotResult = {
  shotId: string;
  title: string;
  oldDurationSec: number;
  newDurationSec: number;
  speechDurationSec: number;
  autoTrimmedOutSec?: number;
};

export type AudioFirstSyncResult = {
  ok: boolean;
  updatedCount: number;
  skippedUnvoicedCount: number;
  changes: AudioFirstSyncShotResult[];
  workspace?: ProjectWorkspace;
  message: string;
};

export type ShotVisualReviewResult = {
  ok: boolean;
  cached?: boolean;
  localOnly?: boolean;
  contactSheetPath?: string;
  noteText?: string;
  issues?: string[];
  score?: number | null;
  providerLabel?: string;
  message: string;
};

export type TranslatedCue = {
  shotId: string;
  orderIndex: number;
  speaker: string;
  original: string;
  translated: string;
};

export type V3SimpleMediaResult = {
  ok: boolean;
  mediaPath?: string;
  takeId?: string;
  workspace?: ProjectWorkspace;
  outputDir?: string;
  message: string;
};

export interface V3DesktopApiMethods {
  syncShotDurationsToSpeech: (input: {
    projectId: string;
    episodeId: string;
    leadPadSec?: number;
    tailPadSec?: number;
    onlyExpand?: boolean;
  }) => Promise<AudioFirstSyncResult>;
  inspectShotVisuals: (input: {
    projectId: string;
    shotId: string;
    forceRefresh?: boolean;
  }) => Promise<ShotVisualReviewResult>;
  runLipSyncJob: (input: { projectId: string; shotId: string }) => Promise<V3SimpleMediaResult>;
  runStsVoiceSwap: (input: {
    projectId: string;
    shotId: string;
    targetCharacterAssetId?: string;
  }) => Promise<V3SimpleMediaResult>;
  applyColorMatch: (input: {
    projectId: string;
    shotId: string;
    referenceShotId?: string;
  }) => Promise<V3SimpleMediaResult>;
  retakeVideoSegment: (input: {
    projectId: string;
    shotId: string;
    inSec: number;
    outSec: number;
    replacementFilePath?: string;
  }) => Promise<V3SimpleMediaResult>;
  inpaintFirstFrame: (input: {
    projectId: string;
    shotId: string;
    maskPngDataUrl: string;
    prompt: string;
  }) => Promise<V3SimpleMediaResult>;
  exportJianyingDraft: (input: {
    projectId: string;
    episodeId: string;
    outputDir?: string;
  }) => Promise<{ ok: boolean; draftDir?: string; trackCount?: number; durationUs?: number; message: string }>;
  exportSpatialOpenPack: (input: {
    projectId: string;
    shotId: string;
    outputDir?: string;
  }) => Promise<{ ok: boolean; outputDir?: string; files?: string[]; message: string }>;
  translateEpisodeSubtitles: (input: {
    projectId: string;
    episodeId: string;
    targetLang: string;
    glossary?: Record<string, string>;
  }) => Promise<{ ok: boolean; cues?: TranslatedCue[]; message: string }>;
  importAssetVariantImage: (input: {
    projectId: string;
    assetId: string;
    variantId: string;
    sourceFilePath?: string;
  }) => Promise<V3SimpleMediaResult>;
  cancelRunningJob: (input: { projectId: string; jobId: string }) => Promise<{ ok: boolean; message: string }>;
  getMediaFilmstrip: (input: {
    projectId: string;
    mediaPath: string;
    tileCount?: number;
    trimInSec?: number;
    trimOutSec?: number;
  }) => Promise<MediaFilmstripResult>;
}

export type MediaFilmstripResult = {
  ok: boolean;
  cached?: boolean;
  spriteMediaPath: string | null;
  tileCount: number;
  message: string;
};
