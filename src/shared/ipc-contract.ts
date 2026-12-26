import type { PreviewTimelineRequest, PreviewTimelineResult } from "./preview-timeline";
import type {
  Asset,
  AssetKind,
  CreateProjectInput,
  Episode,
  Job,
  ProjectSummary,
  ProjectWorkspace,
  Shot,
  TakeKind,
  UpdateAssetInput,
  UpdateEpisodeInput,
  UpdateProjectSettingsInput,
  UpdateShotInput,
} from "./types/domain";
import type { V3DesktopApiMethods } from "./types/v3-ipc";
import type { V33ExportDesktopApi } from "./types/v33-export-ipc";
import type { V33DirectorDesktopApi } from "./types/v33-director-ipc";
import type { V33SpatialDesktopApi } from "./types/v33-spatial-ipc";
import type { V33SafetyDesktopApi } from "./types/v33-safety-ipc";
import type { V33StoryDesktopApi } from "./types/v33-story-ipc";
import type {
  BatchGenerationMode,
  BatchGenerationPlan,
  BatchProgressSnapshot,
  DirectorProposal,
  GenerationPlan,
  JobExecutionResult,
  OAuthLoginResult,
  ProviderTestResult,
} from "./types/jobs";
import type {
  DeliveryQueueView,
  EpisodeContentQcResult,
  RunMultiEpisodeDeliveryInput,
  RunMultiEpisodeDeliveryResult,
} from "./types/delivery";
import type {
  DownloadWatchState,
  ExternalDownloadEvent,
  ExternalDropCommitInput,
  ExternalDropCommitResult,
  ExternalDropScanResult,
  ExternalPackExportResult,
} from "./types/external-pack";
import type { ModelCenterSnapshot, ModelRouting, OAuthProviderId, ProviderConfigView, SaveProviderConfigInput } from "./types/provider";

import type {
  BudgetSummaryView,
  EpisodeFinOpsSandbox,
  ProjectBudgetOverview,
  ResumePlannedLedgerInput,
  ResumePlannedLedgerResult,
  SetProjectBudgetCapInput,
} from "./types/budget";
import type { ConfirmUnknownTextLedgerReview, UnknownTextLedgerReview } from "./types/budget-manual-review";
import type { InterruptedDirectorScene, ResolveInterruptedDirectorScene } from "./types/director-recovery";
import type {
  EpisodeQcReport,
  FcpxmlSrtFallbackInput,
  FcpxmlSrtFallbackResult,
  JianyingImportApplyInput,
  JianyingImportApplyResult,
  JianyingInspectResult,
} from "./types/jianying-roundtrip";
import type { ProjectExportOptions, ProjectExportOptionsRecord } from "./types/project-export-options";
import type {
  ArchiveResult,
  BuiltinBgmTrack,
  ExportEpisodeResult,
  ExportMode,
  ExportPreflightReport,
  ExportProgressEvent,
  FetchModelsResult,
  FfmpegStatus,
} from "./types/media-export";

export type * from "./types/media-export";
export type * from "./types/budget";

import type { SeamContinuationDesktopApi } from "./types/seam-continuation-ipc";
import type { SpatialStageDesktopApi } from "./types/spatial-stage-ipc";
import type { AivoraV22DesktopApi } from "./types/v22-workbench";
import type { AivoraV23DesktopApi } from "./types/v23-features";
import type { HardwareEncoderPreference, V24DesktopApi } from "./types/v24-ipc";

export type AssetCleanupCandidate = {
  path: string;
  kind: "asset" | "cache";
  size: number;
  sha256: string;
  fileIdentity?: string;
};

export type QuarantinedAssetItem = {
  fileKey: string;
  batch: string;
  name: string;
  sha256: string;
  conflicts: boolean;
};

export type AivoraDesktopApi = AivoraV22DesktopApi & AivoraV23DesktopApi & V24DesktopApi & SeamContinuationDesktopApi & SpatialStageDesktopApi & V3DesktopApiMethods
  & V33ExportDesktopApi & V33DirectorDesktopApi & V33SpatialDesktopApi & V33SafetyDesktopApi & V33StoryDesktopApi & {
  // Projects & workspace
  listProjects: () => Promise<ProjectSummary[]>;
  createProject: (input: CreateProjectInput) => Promise<ProjectWorkspace>;
  openDemoProject: () => Promise<ProjectWorkspace>;
  openProject: (projectId: string, options?: { restoreManualSplits?: boolean }) =>
    Promise<ProjectWorkspace & { manualSplitUndo?: import("./types/v24-ipc").ManualSplitUndo[] }>;
  deleteProject: (projectId: string) => Promise<{ ok: boolean }>;
  updateProjectSettings: (input: UpdateProjectSettingsInput) => Promise<ProjectWorkspace>;

  // Episodes, assets, shots, takes
  createEpisode: (projectId: string, title?: string) => Promise<Episode>;
  updateEpisode: (input: UpdateEpisodeInput) => Promise<Episode>;
  createAsset: (input: {
    projectId: string;
    kind: AssetKind;
    name: string;
    description?: string;
    lightingNotes?: string;
    voiceId?: string | null;
  }) => Promise<Asset>;
  updateAsset: (input: UpdateAssetInput) => Promise<Asset>;
  toggleAssetLock: (projectId: string, assetId: string) => Promise<Asset>;
  importAssetImage: (input: {
    projectId: string;
    assetId: string;
    sourceFilePath?: string;
  }) => Promise<{ ok: boolean; asset?: Asset; message: string }>;
  selectAssetCandidate: (input: {
    projectId: string;
    assetId: string;
    mediaPath: string;
  }) => Promise<Asset>;

  createShot: (input: {
    projectId: string;
    episodeId: string;
    sceneId: string;
    beforeShotId?: string | null;
  }) => Promise<Shot>;
  moveShot: (input: {
    projectId: string;
    shotId: string;
    direction: "up" | "down";
  }) => Promise<ProjectWorkspace>;
  deleteShot: (input: { projectId: string; shotId: string }) => Promise<ProjectWorkspace>;
  batchTransitions: (input: import("./batch-transitions").BatchTransition) => Promise<{
    inverse: import("./batch-transitions").BatchTransition; workspace: ProjectWorkspace;
  }>;
  updateShot: (input: UpdateShotInput) => Promise<Shot>;
  saveCandidateReview: (input: import("./types/candidate-video-review").SaveCandidateReview) =>
    Promise<import("./types/candidate-video-review").CandidateVideoReview[]>;
  selectTake: (input: {
    projectId: string;
    shotId: string;
    takeId: string;
    kind: TakeKind;
    keepOriginalAudio?: boolean;
    candidateTiming?: import("./candidate-video-timing").CandidateVideoTiming;
    selectionRestore?: { expected: import("./take-selection-history").TakeSelectionSnapshot; target: import("./take-selection-history").TakeSelectionSnapshot };
  }) => Promise<ProjectWorkspace>;
  titleShot: (input: import("./title-shot").TitleShotInput) => Promise<import("./title-shot").TitleShotReply>;
  manageRhythmCards: (input: import("./rhythm-cards").RhythmCardsInput) => Promise<import("./rhythm-cards").RhythmCardsReply>;
  addSyntheticTake: (input: {
    projectId: string;
    shotId: string;
    kind: TakeKind;
    label?: string;
  }) => Promise<ProjectWorkspace>;
  importShotTake: (input: {
    flowReturnEpisodeId?: string;
    projectId: string;
    shotId: string;
    kind: TakeKind;
    sourceFilePath?: string;
    adoptImmediately?: boolean;
  }) => Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>;
  extractPrevShotTailFrame: (input: {
    projectId: string;
    shotId: string;
  }) => Promise<{ ok: boolean; mediaPath?: string; workspace?: ProjectWorkspace; message: string }>;
  applyEndFrame: (input: { projectId: string; episodeId: string; shotId: string; sha: string;
    expectedUpdatedAt: string; previous: string | null; mode: string }) => Promise<ProjectWorkspace>;
  importShotEndFrame: (input: {
    projectId: string;
    shotId: string;
    sourceFilePath?: string;
  }) => Promise<{ ok: boolean; mediaPath?: string; workspace?: ProjectWorkspace; message: string }>;
  importShotReferenceVideo: (input: {
    projectId: string;
    shotId: string;
    sourceFilePath?: string;
  }) => Promise<{ ok: boolean; mediaPath?: string; workspace?: ProjectWorkspace; message: string }>;
  previewShotSeam: (input: {
    projectId: string; episodeId: string;
    shotId: string; measure?: boolean;
  }) => Promise<{ ok: boolean; mediaPath?: string; reviewDigest?: string; durationSec?: number; probe?: import("./hybrid-join").JoinProbe; message: string }>;

  // External web workflow pack export & drop-folder batch import
  exportExternalShotPack: (input: {
    confirmedVideoPlan?: GenerationPlan;
    tailRepair?: import("./tail-edit").TailSelection;
    flowNotes?: import("./flow-notes").FlowNotesQuery;
    projectId: string;
    episodeId: string;
    targetDir?: string;
  }) => Promise<ExternalPackExportResult>;
  scanExternalDropFolder: (input: {
    projectId: string;
    episodeId: string;
    folderDir?: string;
  }) => Promise<ExternalDropScanResult>;
  commitExternalDropImport: (input: ExternalDropCommitInput) => Promise<ExternalDropCommitResult>;
  getDownloadWatchState: () => Promise<DownloadWatchState>;
  configureDownloadWatch: (input: {
    enabled: boolean;
    folderDir?: string;
    pickFolder?: boolean;
    projectId?: string;
  }) => Promise<DownloadWatchState>;
  onExternalDownloadDetected: (listener: (event: ExternalDownloadEvent) => void) => () => void;

  // Project BGM & real FFmpeg export
  importProjectBgm: (
    projectId: string,
    sourceFilePath?: string,
  ) => Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>;
  listBuiltinBgm: () => Promise<BuiltinBgmTrack[]>;
  applyBuiltinBgm: (input: {
    projectId: string;
    trackId: string;
    episodeId?: string;
    cueId?: string;
  }) => Promise<{ ok: boolean; projectId: string; workspace?: ProjectWorkspace; assetId?: string; message: string }>;
  updateEpisodeBgmCues: (input: {
    projectId: string;
    episodeId: string;
    bgmCues: import("./types/domain").EpisodeBgmCue[];
  }) => Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>;
  autoPlanEpisodeBgm: (input: {
    projectId: string;
    episodeId: string;
  }) => Promise<{
    ok: boolean;
    workspace?: ProjectWorkspace;
    cues: import("./types/domain").EpisodeBgmCue[];
    message: string;
  }>;
  generateProjectBgm: (input: {
    projectId: string;
    providerId: string;
    modelId: string;
    prompt: string;
    approvalId: string;
  }) => Promise<{
    ok: boolean;
    projectId: string;
    candidateAssetId?: string;
    candidateMediaPath?: string;
    modelId?: string;
    workspace?: ProjectWorkspace;
    message: string;
  }>;
  applyProjectBgmCandidate: (input: {
    projectId: string;
    assetId: string;
  }) => Promise<{ ok: boolean; projectId: string; workspace?: ProjectWorkspace; message: string }>;
  deleteProjectBgmCandidate: (input: {
    projectId: string;
    assetId: string;
  }) => Promise<{ ok: boolean; projectId: string; workspace?: ProjectWorkspace; message: string }>;
  clearProjectBgm: (projectId: string) => Promise<ProjectWorkspace>;
  getEpisodePreviewTimeline: (input: PreviewTimelineRequest) => Promise<PreviewTimelineResult>;
  checkFfmpegStatus: () => Promise<FfmpegStatus>;
  preflightExportEpisode: (input: {
    projectId: string;
    episodeId: string;
  }) => Promise<ExportPreflightReport>;
  exportEpisodeVideo: (input: {
    progressId?: string;
    projectId: string;
    episodeId: string;
    runQc?: boolean;
    exportMode?: ExportMode;
    encoderPreference?: HardwareEncoderPreference;
    aigcLabeling?: boolean; aigcLabelText?: string; autoRoomTone?: boolean;
  }) => Promise<ExportEpisodeResult>;
  cancelEpisodeExport: () => Promise<{ ok: boolean; message: string }>;
  onExportProgress: (listener: (event: ExportProgressEvent) => void) => () => void;
  revealPathInFolder: (filePath: string) => Promise<{ ok: boolean }>;
  openExternalUrl: (url: string) => Promise<{ ok: boolean; message?: string }>;

  // Archive, backup & maintenance
  exportProjectArchive: (projectId: string) => Promise<ArchiveResult>;
  recoverProjectFolder: () => Promise<{ ok: boolean; canceled?: boolean; project?: ProjectWorkspace; message: string }>;
  relinkArchiveMedia: (input: import("./types/archive-relink").ArchiveRelink) => Promise<import("./types/archive-relink").ArchiveRelinkResult>;
  importProjectArchive: () => Promise<{
    ok: boolean;
    canceled?: boolean;
    project?: ProjectWorkspace;
    message: string;
  }>;
  cleanUnreferencedAssets: (projectId: string, approved?: AssetCleanupCandidate[]) => Promise<{
    ok: boolean;
    removedFiles: number;
    freedBytes: number;
    message: string;
  }>;
  previewAssetCleanup: (projectId: string) => Promise<{
    ok: boolean;
    candidates: AssetCleanupCandidate[];
    message: string;
  }>;
  listQuarantinedAssets: (projectId: string) => Promise<QuarantinedAssetItem[]>;
  restoreQuarantinedAssets: (
    projectId: string,
    selected: { batch: string; name: string; sha256: string; fileKey: string }[],
  ) => Promise<{ restored: number; skipped: number }>;

  // Model center & OAuth (global.db)
  getModelCenter: () => Promise<ModelCenterSnapshot>;
  saveProviderConfig: (input: SaveProviderConfigInput) => Promise<ProviderConfigView>;
  deleteProviderConfig: (providerId: string) => Promise<{ ok: boolean }>;
  updateModelRouting: (routing: Partial<ModelRouting>, revision?: string, suggestions?: boolean) => Promise<ModelRouting>;
  testProviderConnection: (providerId: string, localGoogleLabel?: string) => Promise<ProviderTestResult>;
  fetchProviderModels: (providerId: string) => Promise<FetchModelsResult>;
  refreshChatGptModels: () => Promise<FetchModelsResult>;
  refreshOAuthModels: (providerId: OAuthProviderId) => Promise<FetchModelsResult>;
  updateOAuthModels: (input: {
    providerId: OAuthProviderId;
    models: string[];
  }) => Promise<ModelCenterSnapshot>;
  oauthStartLogin: (providerId: OAuthProviderId) => Promise<OAuthLoginResult>;
  oauthDisconnect: (providerId: OAuthProviderId) => Promise<{ ok: boolean; message: string }>;

  // 3-Step Story Pipeline: Screenwriter Outline -> Director Split -> Script Review (+ on-demand Action Polish)
  proposeScreenplayDraft: (input: import("./screenplay-writing").ScreenplayDraftInput) => Promise<{ ok: boolean; scriptText?: string; message: string }>;
  proposeScreenwriterOutline: (input: {
    projectId: string;
    rawText: string;
    defaultTitle?: string;
  }) => Promise<{
    ok: boolean;
    outline?: import("./types/story-pipeline").ScreenwriterOutlineProposal;
    message: string;
  }>;
  applyScreenwriterOutline: (input: {
    projectId: string;
    outline: import("./types/story-pipeline").ScreenwriterOutlineProposal;
    replaceEmptyFirstEpisode?: boolean;
    replaceEpisodeId?: string | null;
    expectedScriptText?: string;
  }) => Promise<{
    ok: boolean;
    workspace?: ProjectWorkspace;
    createdEpisodeIds?: string[];
    message: string;
  }>;
  proposeDirectorSplit: (input: import("./director-web-handoff").DirectorSplitInput) =>
    Promise<import("./director-web-handoff").DirectorSplitResult>;
  applyDirectorProposal: (input: {
    projectId: string;
    episodeId: string;
    proposal: DirectorProposal;
    allowIncompleteEnding?: boolean;
  }) => Promise<{ ok: boolean; workspace?: ProjectWorkspace; undoToken?: string; message: string }>;
  undoDirectorApply: (input: {
    projectId: string;
    undoToken: string;
  }) => Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>;
  getDirectorUndoState: (input: {
    projectId: string;
    episodeId: string;
  }) => Promise<{ undoToken: string | null }>;
  reviewEpisodeShots: (input: {
    projectId: string;
    episodeId: string;
    softTargetShotsPerScene?: number;
  }) => Promise<{
    ok: boolean;
    report?: import("./types/story-pipeline").ScriptReviewReport;
    message: string;
  }>;
  proposeActionPolish: (input: {
    projectId: string;
    shotId: string;
  }) => Promise<{
    ok: boolean;
    proposal?: import("./types/story-pipeline").ActionPolishProposal;
    message: string;
  }>;
  proposePerformanceSheet: (input: {
    projectId: string;
    shotId: string;
    profile?: import("./types/performance-sheet").PerformanceProfile;
  }) => Promise<{
    ok: boolean;
    sheet?: import("./types/performance-sheet").ShotPerformanceSheet;
    message: string;
  }>;

  // Anti-duplicate-charge Job Queue & Incremental Batch Scheduler
  prepareGenerationPlan: (input: {
    flowExportOnly?: boolean;
    projectId: string;
    shotId: string;
    assetId?: string;
    kind: "image" | "video" | "speech";
    targetRole?: import("./types/jobs").ImageTargetRole;
    qualityTier?: "draft" | "final";
  }) => Promise<GenerationPlan>;
  confirmAndRunJob: (plan: GenerationPlan) => Promise<JobExecutionResult>;
  recoverUnknownJob: (input: {
    projectId: string;
    jobId: string;
    remoteTaskId?: string;
  }) => Promise<JobExecutionResult>;
  listProjectJobs: (projectId: string) => Promise<Job[]>;
  prepareBatchPlan: (input: {
    projectId: string;
    episodeId: string;
    mode: BatchGenerationMode;
    qualityTier?: "draft" | "final";
    onlyUpgradeDrafts?: boolean;
    shotIds?: string[];
    forceCandidates?: boolean;
  }) => Promise<BatchGenerationPlan>;
  startBatchRun: (plan: BatchGenerationPlan) => Promise<BatchProgressSnapshot>;
  pauseBatchRun: (projectId: string) => Promise<{ ok: boolean; message: string }>;
  getBatchProgress: (projectId: string) => Promise<BatchProgressSnapshot | null>;

  // App lifecycle, drag-and-drop & diagnostics
  onFlushBeforeClose: (listener: () => void) => () => void;
  notifyFlushComplete: (ok: boolean) => void;
  getAppInfo: () => Promise<{
    version: string;
    workspaceRoot: string;
    sqliteEngine: string;
    platform: string;
  }>;
  loadDeliveryQueue: (projectId: string) => Promise<DeliveryQueueView | null>;
  runMultiEpisodeDelivery: (input: RunMultiEpisodeDeliveryInput) => Promise<RunMultiEpisodeDeliveryResult>;
  runEpisodeContentQc: (input: { projectId: string; episodeId: string; humanSignedOff?: boolean; verifyDelivery?: boolean }) => Promise<EpisodeContentQcResult>;
  signOffEpisodeReview: (input: import("./dialogue-listening").EpisodeReviewInput) => Promise<{ ok: boolean; snapshotDigest: string; workspace?: ProjectWorkspace; message: string }>;
  getBudgetOverview: (projectId: string, detail?: "production") => Promise<ProjectBudgetOverview>;
  setProjectBudgetCap: (input: SetProjectBudgetCapInput) => Promise<BudgetSummaryView>;
  confirmMediaCharge: (input: import("./types/budget").ConfirmMediaCharge) => Promise<void>;
  resumePlannedLedger: (input: ResumePlannedLedgerInput) => Promise<ResumePlannedLedgerResult>;
  listInterruptedDirectorScenes: (input: { projectId: string; episodeId: string }) => Promise<InterruptedDirectorScene[]>;
  resolveInterruptedDirectorScene: (input: ResolveInterruptedDirectorScene) => Promise<{ ok: boolean; message: string }>;
  listUnknownTextLedgerReviews: (input: { projectId: string }) => Promise<UnknownTextLedgerReview[]>;
  confirmUnknownTextLedgerReview: (
    input: ConfirmUnknownTextLedgerReview,
  ) => Promise<{ ok: boolean; message: string; summary?: BudgetSummaryView }>;
  estimateEpisodeFinOpsSandbox: (input: { projectId: string; episodeId: string }) => Promise<EpisodeFinOpsSandbox>;
  inspectJianyingDraftDiff: (input: {
    projectId: string;
    episodeId: string;
    draftDir: string;
  }) => Promise<JianyingInspectResult>;
  applyJianyingDraftDiff: (input: JianyingImportApplyInput) => Promise<JianyingImportApplyResult>;
  exportFcpxmlSrtFallback: (input: FcpxmlSrtFallbackInput) => Promise<FcpxmlSrtFallbackResult>;
  runEpisodeOverseasQc: (input: { projectId: string; episodeId: string }) => Promise<EpisodeQcReport>;
  getProjectExportOptions: (input: { projectId: string }) => Promise<ProjectExportOptionsRecord>;
  saveProjectExportOptions: (input: {
    projectId: string;
    options: ProjectExportOptions;
    expectedRevision?: number;
  }) => Promise<ProjectExportOptionsRecord>;
  listEpisodeShotFeedback(projectId: string, episodeId: string): Promise<import("./types/shot-feedback").ShotFeedback[]>;
  updateShotFeedbackStatus(input: { projectId: string; feedbackId: string; status: "open" | "resolved" }): Promise<import("./types/shot-feedback").ShotFeedback>;
  listShotFeedback: (input: { projectId: string; shotId: string }) => Promise<{
    items: Array<import("./director-assistant-context").DirectorFeedbackNote & { shotId: string; createdAt: string; authorRole?: string }>;
    aiTurns: Array<{
      id: string;
      feedbackId: string | null;
      status: string;
      suggestion: string;
      acceptedAt: string | null;
      createdAt: string;
    }>;
  }>;
  saveShotFeedback: (input: {
    annotations?: import("./types/shot-feedback").ShotFeedbackAnnotation[];
    anchor?: { episodeTimeSec: number; sourceTimeSec: number; expectedTakeId: string | null; expectedEpisodeDigest: string };
    projectId: string;
    episodeId: string;
    shotId: string;
    note: string;
  }) => Promise<{ ok: boolean; id: string }>;
  mediaUrl: (projectId: string, relativePath: string) => string;
  resolveDroppedFilePath?: (file: File) => string | null;
};

export { IPC_CHANNELS } from "./ipc-channels";
