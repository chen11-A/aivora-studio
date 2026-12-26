import type { ProjectWorkspace } from "./domain";

export type ShotAudioMode = "auto" | "native_dialogue" | "tts_dub" | "ambient_plus_vo";
export type VideoQualityTier = "draft" | "final";

export const V3_IPC_CHANNELS = {
  SYNC_SHOT_DURATIONS_TO_SPEECH: "aivora:v3:sync-durations-to-speech",
  CONFIRM_FIRST_FRAME_CRITICAL_REVIEW: "aivora:v3:confirm-first-frame-critical-review",
  PREPARE_FIRST_FRAME_CRITICAL_REVIEW: "aivora:v3:prepare-first-frame-critical-review",
  INSPECT_SHOT_VISUALS: "aivora:v3:inspect-shot-visuals",
  PREPARE_AUXILIARY_ACTION: "aivora:v3:prepare-auxiliary-action",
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
  INBOX_LIST_ITEMS: "aivora:v3:inbox-list",
  INBOX_ASSIGN_ITEM: "aivora:v3:inbox-assign",
  INBOX_DISMISS_ITEM: "aivora:v3:inbox-dismiss",
  TAKE_UPDATE_META: "aivora:v3:take-update-meta",
  TAKE_DELETE_CANDIDATE: "aivora:v3:take-delete-candidate",
  SPLIT_LONG_TAKE_MULTI_CUT: "aivora:v3:split-long-take-multi-cut",
  ASSIGN_SHARED_TAKE_SEGMENTS: "aivora:v3:assign-shared-take-segments",
} as const;

export type AudioFirstSyncShotResult = {
  shotId: string;
  title: string;
  oldDurationSec: number;
  newDurationSec: number;
  speechDurationSec: number;
  speechTakeId: string;
  visualTakeId: string | null;
  visualDurationSec: number | null;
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
  sampleTimesSec?: number[];
  noteText?: string;
  issues?: string[];
  score?: number | null;
  providerLabel?: string;
  message: string;
};

export type TranslatedCue = {
  cueId: string;
  shotId: string;
  orderIndex: number;
  speaker: string;
  original: string;
  translated: string;
  startSec: number | null;
  endSec: number | null;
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
  prepareFirstFrameCriticalReview: (input: { projectId: string; shotId: string }) => Promise<{ ok: boolean; conditions: import("../first-frame-critical").FirstFrameCriticalKind[]; digest?: string | null; mediaPath?: string; message: string }>;
  confirmFirstFrameCriticalReview: (input: { projectId: string; shotId: string; acknowledged: import("../first-frame-critical").FirstFrameCriticalKind[]; expectedDigest: string }) => Promise<{ ok: boolean; message: string }>;
  syncShotDurationsToSpeech: (input: {
    projectId: string;
    episodeId: string;
    leadPadSec?: number;
    tailPadSec?: number;
    onlyExpand?: boolean;
    shotId?: string;
    dryRun?: boolean;
    expectedShotUpdatedAt?: string;
    expectedSpeechTakeId?: string;
    expectedSpeechDurationSec?: number;
    expectedVisualTakeId?: string | null;
    expectedVisualDurationSec?: number | null;
  }) => Promise<AudioFirstSyncResult>;
  inspectShotVisuals: (input: {
    projectId: string;
    shotId: string;
    forceRefresh?: boolean;
    approvalId?: string;
  }) => Promise<ShotVisualReviewResult>;
  prepareAuxiliaryAction: (input: import("./auxiliary-approval").AuxiliaryActionInput) => Promise<{ ok: true; preview: import("./auxiliary-approval").AuxiliaryActionPreview } | { ok: false; message: string }>;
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
    shotIds?: string[];
    cueIds?: string[];
    approvalId?: string;
  }) => Promise<{ ok: boolean; cues?: TranslatedCue[]; missingShotIds?: string[]; missingCueIds?: string[]; timingSnapshotKey?: string; message: string }>;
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
  listExternalInbox: (input: {
    projectId: string;
    episodeId?: string | null;
  }) => Promise<ExternalInboxListResult>;
  assignExternalInboxItem: (input: {
    projectId: string;
    itemId: string;
    shotId: string;
    adoptImmediately?: boolean;
  }) => Promise<V3SimpleMediaResult>;
  dismissExternalInboxItem: (input: { itemId: string }) => Promise<{ ok: boolean; remainingCount: number }>;
  updateTakeMeta: (input: {
    projectId: string;
    takeId: string;
    rating?: number;
    favorite?: boolean;
    rejected?: boolean;
  }) => Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>;
  deleteCandidateTake: (input: {
    projectId: string;
    shotId: string;
    takeId: string;
  }) => Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>;
  splitLongTakeMultiCut: (input: {
    projectId: string;
    shotId: string;
    cutPointsSec: number[];
  }) => Promise<{ ok: boolean; shotIds?: string[]; workspace?: ProjectWorkspace; message: string }>;
  assignSharedTakeSegments: (input: {
    projectId: string;
    sourceTakeId: string;
    assignments: Array<{ shotId: string; trimInSec: number; trimOutSec: number }>;
  }) => Promise<{ ok: boolean; assignedShotIds?: string[]; skippedLockedShotIds?: string[]; workspace?: ProjectWorkspace; message: string }>;
}

export type MediaFilmstripResult = {
  ok: boolean;
  cached?: boolean;
  spriteMediaPath: string | null;
  tileCount: number;
  message: string;
};

export type ExternalInboxItemView = {
  id: string;
  filePath: string;
  fileName: string;
  sizeBytes: number;
  mediaKind: "video" | "image";
  sha256: string;
  detectedAt: string;
  durationSec: number | null;
  thumbnailDataUrl: string | null;
  recommendedShotId: string | null;
  recommendedShotLabel: string | null;
  similarityPct: number | null;
  matchReason: "filename" | "dhash" | null;
};

export type ExternalInboxListResult = {
  ok: boolean;
  items: ExternalInboxItemView[];
  watchEnabled: boolean;
  watchFolderDir: string;
};
