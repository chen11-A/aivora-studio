import type { ProjectWorkspace, VideoGenMode } from "./domain";

export type SeamRepairStrategy =
  | "trim_only"
  | "extend_tail"
  | "new_angle"
  | "insert_bridge";

export type SeamRepairPlacement =
  | "replace_next"
  | "replace_prev"
  | "insert_between";

export type SeamHandoffTarget =
  | "api"
  | "flow_extend"
  | "flow_frames"
  | "flow_ingredients";

export type SeamCandidateStatus =
  | "packed_awaiting_manual_flow"
  | "api_submitted"
  | "returned_candidate"
  | "adopted"
  | "discarded";

export type SeamContinuationCandidate = {
  id: string;
  prevShotId: string;
  nextShotId: string;
  strategy: SeamRepairStrategy;
  placement: SeamRepairPlacement;
  handoffTarget: SeamHandoffTarget;
  status: SeamCandidateStatus;
  prompt: string;
  actionBeat: string;
  referenceLabels: string[];
  excludedZoneLabels: string[];
  sourcePrevTakeId: string | null;
  sourcePrevTrimInSec: number;
  sourcePrevTrimOutSec: number;
  packDir: string | null;
  dropDir: string | null;
  flowUrl: string | null;
  candidateTakeId: string | null;
  mediaPath: string | null;
  mediaSha256: string | null;
  durationSec: number | null;
  jobId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type SeamTimelineImpact = {
  placement: SeamRepairPlacement;
  cutTimeSec: number;
  downstreamShotCount: number;
  affectedSubtitleCueCount: number;
  affectedBgmCueCount: number;
  willShiftTimeline: boolean;
  summary: string;
};

export type SeamHandoffCompatibility = {
  handoffTarget: SeamHandoffTarget;
  effectiveVideoGenMode: VideoGenMode;
  includeTailClip: boolean;
  includePrevTailFrame: boolean;
  includeNextHeadFrame: boolean;
  includeLockedRefs: boolean;
  warnings: string[];
  blockingReason: string | null;
};

export type SeamGroundedReferenceSummary = {
  assetId: string;
  name: string;
  kind: "character" | "scene" | "prop";
  mediaPath: string;
};

export type SeamAnalysisResult = {
  ok: boolean;
  message?: string;
  projectId: string;
  episodeId: string;
  prevShotId: string;
  nextShotId: string;
  prevShotIndex: number;
  nextShotIndex: number;
  prevShotTitle: string;
  nextShotTitle: string;
  prevAdoptedTakeId: string | null;
  prevAdoptedVersion: number | null;
  nextAdoptedTakeId: string | null;
  nextAdoptedVersion: number | null;
  prevTrimInSec: number;
  prevTrimOutSec: number;
  nextTrimInSec: number;
  nextTrimOutSec: number;
  prevSourceDurationSec: number;
  nextSourceDurationSec: number;
  sparePrevTailSec: number;
  spareNextHeadSec: number;
  prevAlternateTakeCount: number;
  nextAlternateTakeCount: number;
  canFixWithoutGeneration: boolean;
  noGenReasons: string[];
  sameZone: boolean;
  targetZoneLabel: string;
  excludedZoneLabels: string[];
  recommendedStrategy: SeamRepairStrategy;
  recommendedPlacement: SeamRepairPlacement;
  recommendedHandoffTarget: SeamHandoffTarget;
  strategyReasons: string[];
  defaultActionBeat: string;
  compiledPrompt: string;
  promptContradictions: string[];
  groundedRefs: SeamGroundedReferenceSummary[];
  timelineImpactByPlacement: Record<SeamRepairPlacement, SeamTimelineImpact>;
  apiProviderConfigured: boolean;
  apiProviderLabel: string;
  apiProtocol: string;
  apiModelId: string;
  compatibilityByTarget: Record<SeamHandoffTarget, SeamHandoffCompatibility>;
  candidates: SeamContinuationCandidate[];
  framePreviews?: { first: { mediaPath: string; mediaSha256: string } | null; next: { mediaPath: string; mediaSha256: string } | null };
};

export type AnalyzeSeamContinuationInput = {
  projectId: string;
  episodeId: string;
  prevShotId: string;
  nextShotId: string;
  previewFrames?: boolean;
};

export type SeamFrameReview = { firstSha256: string; targetSha256: string | null; targetChoice: string; prompt: string; strategy: SeamRepairStrategy; placement: SeamRepairPlacement };

export type ExportSeamFlowPackInput = {
  projectId: string;
  episodeId: string;
  prevShotId: string;
  nextShotId: string;
  strategy: SeamRepairStrategy;
  placement: SeamRepairPlacement;
  handoffTarget: Exclude<SeamHandoffTarget, "api">;
  actionBeat?: string;
  promptOverride?: string;
  allowContradictionOverride?: boolean;
  targetDir?: string;
  flowUrl?: string;
  openFlowInBrowser?: boolean;
  frameReview?: SeamFrameReview;
};

export type ExportSeamFlowPackResult = {
  ok: boolean;
  message: string;
  candidate?: SeamContinuationCandidate;
  workspace?: ProjectWorkspace;
  outputDir?: string;
  dropDir?: string;
  packedFiles?: string[];
  promptFilePath?: string;
  manifestPath?: string;
  openedBrowser?: boolean;
};

export type SubmitSeamApiInput = {
  projectId: string;
  episodeId: string;
  prevShotId: string;
  nextShotId: string;
  strategy: SeamRepairStrategy;
  placement: SeamRepairPlacement;
  actionBeat?: string;
  promptOverride?: string;
  allowContradictionOverride?: boolean;
  frameReview?: SeamFrameReview;
};

export type SubmitSeamApiResult = {
  ok: boolean;
  message: string;
  candidate?: SeamContinuationCandidate;
  workspace?: ProjectWorkspace;
  jobId?: string;
};

export type ImportSeamCandidateInput = {
  projectId: string;
  episodeId: string;
  prevShotId: string;
  nextShotId: string;
  candidateId?: string;
  strategy: SeamRepairStrategy;
  placement: SeamRepairPlacement;
  handoffTarget: SeamHandoffTarget;
  actionBeat?: string;
  prompt?: string;
  sourceFilePath?: string;
  scanDropDir?: string;
};

export type ImportSeamCandidateResult = {
  ok: boolean;
  message: string;
  candidate?: SeamContinuationCandidate;
  workspace?: ProjectWorkspace;
};

export type PreviewSeamCandidateInput = {
  keepOriginalAudio?: boolean;
  scope?: "seam" | "episode";
  projectId: string;
  episodeId: string;
  prevShotId: string;
  nextShotId: string;
  candidateId: string;
};

export type PreviewSeamCandidateResult = {
  ok: boolean;
  message: string;
  originalMediaPath?: string;
  originalDurationSec?: number;
  candidateMediaPath?: string;
  candidateDurationSec?: number;
  scope?: "seam" | "episode";
  candidateSubtitleTrackPaused?: boolean;
};

export type AdoptSeamCandidateInput = {
  projectId: string;
  episodeId: string;
  nextShotId: string;
  candidateId: string;
  keepOriginalAudio?: boolean;
  confirmTimelineShift?: boolean;
  shiftEpisodeSubtitles?: boolean;
};

export type AdoptSeamCandidateResult = {
  ok: boolean;
  message: string;
  requiresShiftConfirmation?: boolean;
  impact?: SeamTimelineImpact;
  insertedShotId?: string;
  workspace?: ProjectWorkspace;
};

export const SEAM_CONTINUATION_IPC_CHANNELS = {
  SEAM_ANALYZE_CONTINUATION: "aivora:seam:analyze",
  SEAM_EXPORT_FLOW_PACK: "aivora:seam:export-flow-pack",
  SEAM_SUBMIT_API: "aivora:seam:submit-api",
  SEAM_IMPORT_CANDIDATE: "aivora:seam:import-candidate",
  SEAM_PREVIEW_CANDIDATE: "aivora:seam:preview-candidate",
  SEAM_ADOPT_CANDIDATE: "aivora:seam:adopt-candidate",
  SEAM_REJECT_CANDIDATE: "aivora:seam:reject-candidate",
  SEAM_UNDO_ADOPTION: "aivora:seam:undo-adoption",
} as const;

export interface SeamContinuationDesktopApi {
  analyzeSeamContinuation(input: AnalyzeSeamContinuationInput): Promise<SeamAnalysisResult>;
  exportSeamFlowPack(input: ExportSeamFlowPackInput): Promise<ExportSeamFlowPackResult>;
  submitSeamApiContinuation(input: SubmitSeamApiInput): Promise<SubmitSeamApiResult>;
  importSeamCandidate(input: ImportSeamCandidateInput): Promise<ImportSeamCandidateResult>;
  previewSeamCandidate(input: PreviewSeamCandidateInput): Promise<PreviewSeamCandidateResult>;
  adoptSeamCandidate(input: AdoptSeamCandidateInput): Promise<AdoptSeamCandidateResult>;
  rejectSeamCandidate(input: { projectId: string; episodeId: string; nextShotId: string; candidateId: string }): Promise<AdoptSeamCandidateResult>;
  undoSeamAdoption(input: { projectId: string; episodeId: string; candidateId: string }): Promise<AdoptSeamCandidateResult>;
}
