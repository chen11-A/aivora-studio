import type { AuxiliaryActionInput, PrepareAuxiliaryActionResult } from "./auxiliary-approval";
import type { TimedTranslatedCue } from "../translated-srt";
import type { ShotVisualQcReport } from "./v3-production";

/**
 * v3.3 Export area IPC contract (owned exclusively by the export worktree).
 * Add channels to V33_EXPORT_IPC_CHANNELS, methods to V33ExportDesktopApi, and the
 * method -> channel mapping to V33_EXPORT_INVOKE_SPEC. All three are spread into the
 * central contract automatically (ipc-contract.ts / ipc-bridge-spec.ts).
 */
export const V33_EXPORT_IPC_CHANNELS = {
  READ_SHOT_REVIEW_FRAMES: "aivora:v33:export:read-shot-review-frames",
  PREPARE_AUXILIARY_ACTION: "aivora:v33:export:prepare-auxiliary-action",
  TRANSLATE_EPISODE_SUBTITLES_V33: "aivora:v33:export:translate-subtitles",
  INSPECT_SHOT_VISUALS_V33: "aivora:v33:export:inspect-shot-visuals",
  GET_SHOT_VISUAL_REVIEW: "aivora:v33:export:get-shot-visual-review",
  CONFIRM_TIMED_VISUAL_REVIEW: "aivora:v33:export:confirm-timed-visual-review",
} as const;

export type TranslateEpisodeSubtitlesV33Input = {
  projectId: string;
  episodeId: string;
  targetLang: string;
  glossary?: Record<string, string>;
  shotIds?: string[];
  cueIds?: string[];
  approvalId?: string;
};

export type TranslateEpisodeSubtitlesV33Result = {
  ok: boolean;
  cues?: TimedTranslatedCue[];
  missingShotIds?: string[];
  missingCueIds?: string[];
  timingSnapshotKey?: string;
  message: string;
};

export type InspectShotVisualsV33Input = {
  observationOnly?: boolean;
  projectId: string;
  shotId: string;
  forceRefresh?: boolean;
  approvalId?: string;
};

export type FrameReviewCoverage = {
  startSec: number;
  endSec: number;
  ptsSec: number[];
  occlusion: "unknown";
  warning?: string;
};

export type ShotVisualReviewRecordView = {
  coverage?: FrameReviewCoverage;
  projectId: string;
  shotId: string;
  inputDigest: string;
  sampleTimesSec: number[];
  trimInSec: number;
  trimOutSec: number;
  localOnly: boolean;
  providerLabel: string | null;
  score: number | null;
  issues: string[];
  summary: string;
  checkedAt: string;
};

export type InspectShotVisualsV33Result = {
  ok: boolean;
  cached?: boolean;
  localOnly?: boolean;
  contactSheetPath?: string;
  sampleTimesSec?: number[];
  coverage?: FrameReviewCoverage;
  trimInSec?: number;
  trimOutSec?: number;
  inputDigest?: string;
  noteText?: string;
  issues?: string[];
  score?: number | null;
  providerLabel?: string;
  visualQcReport?: ShotVisualQcReport;
  message: string;
};

export type GetShotVisualReviewResult = {
  ok: boolean;
  record: ShotVisualReviewRecordView | null;
  currentDigest: string;
  isStale: boolean;
  staleReason: string | null;
};

export interface V33ExportDesktopApi {
  readShotReviewFrames: (input: import("./shot-review-frames").ShotFrameRequest) =>
    Promise<import("./shot-review-frames").ShotFrameResult>;
  prepareAuxiliaryAction: (input: AuxiliaryActionInput) => Promise<PrepareAuxiliaryActionResult>;
  translateEpisodeSubtitlesV33: (
    input: TranslateEpisodeSubtitlesV33Input,
  ) => Promise<TranslateEpisodeSubtitlesV33Result>;
  inspectShotVisualsV33: (input: InspectShotVisualsV33Input) => Promise<InspectShotVisualsV33Result>;
  getShotVisualReview: (input: {
    projectId: string;
    shotId: string;
  }) => Promise<GetShotVisualReviewResult>;
  confirmTimedVisualReview: (input: {
    projectId: string;
    shotId: string;
    eventKey: string;
    expected?: import("../timed-visual-review").TimedVisualReviewStamp;
  }) => Promise<{ ok: boolean; message: string }>;
}

export const V33_EXPORT_INVOKE_SPEC: {
  [K in keyof V33ExportDesktopApi]: (typeof V33_EXPORT_IPC_CHANNELS)[keyof typeof V33_EXPORT_IPC_CHANNELS];
} = {
  prepareAuxiliaryAction: V33_EXPORT_IPC_CHANNELS.PREPARE_AUXILIARY_ACTION,
  readShotReviewFrames: V33_EXPORT_IPC_CHANNELS.READ_SHOT_REVIEW_FRAMES,
  translateEpisodeSubtitlesV33: V33_EXPORT_IPC_CHANNELS.TRANSLATE_EPISODE_SUBTITLES_V33,
  inspectShotVisualsV33: V33_EXPORT_IPC_CHANNELS.INSPECT_SHOT_VISUALS_V33,
  getShotVisualReview: V33_EXPORT_IPC_CHANNELS.GET_SHOT_VISUAL_REVIEW,
  confirmTimedVisualReview: V33_EXPORT_IPC_CHANNELS.CONFIRM_TIMED_VISUAL_REVIEW,
};
