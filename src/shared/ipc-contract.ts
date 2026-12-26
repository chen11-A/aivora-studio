import type { PreviewTimelineResult } from "./preview-timeline";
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
import { V3_IPC_CHANNELS, type V3DesktopApiMethods } from "./types/v3-ipc";
import { V33_EXPORT_IPC_CHANNELS, type V33ExportDesktopApi } from "./types/v33-export-ipc";
import { V33_DIRECTOR_IPC_CHANNELS, type V33DirectorDesktopApi } from "./types/v33-director-ipc";
import { V33_SPATIAL_IPC_CHANNELS, type V33SpatialDesktopApi } from "./types/v33-spatial-ipc";
import { V33_SAFETY_IPC_CHANNELS, type V33SafetyDesktopApi } from "./types/v33-safety-ipc";
import { V33_STORY_IPC_CHANNELS, type V33StoryDesktopApi } from "./types/v33-story-ipc";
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
import type {
  ModelCenterSnapshot,
  ModelRouting,
  OAuthProviderId,
  ProviderConfigView,
  SaveProviderConfigInput,
} from "./types/provider";

import type {
  BudgetSummaryView,
  EpisodeFinOpsSandbox,
  ProjectBudgetOverview,
  ResumePlannedLedgerInput,
  ResumePlannedLedgerResult,
  SetProjectBudgetCapInput,
} from "./types/budget";
import { BUDGET_REVIEW_CHANNELS } from "./types/budget-review-channels";
import type {
  ConfirmUnknownTextLedgerReview,
  UnknownTextLedgerReview,
} from "./types/budget-manual-review";
import { DIRECTOR_RECOVERY_CHANNELS } from "./types/director-recovery-channels";
import type {
  InterruptedDirectorScene,
  ResolveInterruptedDirectorScene,
} from "./types/director-recovery";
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

import { SEAM_CONTINUATION_IPC_CHANNELS, type SeamContinuationDesktopApi } from "./types/seam-continuation-ipc";
import { SPATIAL_STAGE_IPC_CHANNELS, type SpatialStageDesktopApi } from "./types/spatial-stage-ipc";
import { V22_IPC_CHANNELS, type AivoraV22DesktopApi } from "./types/v22-workbench";
import { V23_IPC_CHANNELS, type AivoraV23DesktopApi } from "./types/v23-features";
import { V24_IPC_CHANNELS, type HardwareEncoderPreference, type V24DesktopApi } from "./types/v24-ipc";

export type AssetCleanupCandidate = {
  path: string;
  kind: "asset" | "cache";
  size: number;
  sha256: string;
  fileIdentity?: string;
};

export type QuarantinedAssetItem = {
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
  openProject: (projectId: string) => Promise<ProjectWorkspace>;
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
  updateShot: (input: UpdateShotInput) => Promise<Shot>;
  selectTake: (input: {
    projectId: string;
    shotId: string;
    takeId: string;
    kind: TakeKind;
    keepOriginalAudio?: boolean;
    candidateTiming?: import("./candidate-video-timing").CandidateVideoTiming;
    selectionRestore?: { expected: import("./take-selection-history").TakeSelectionSnapshot; target: import("./take-selection-history").TakeSelectionSnapshot };
  }) => Promise<ProjectWorkspace>;
  addSyntheticTake: (input: {
    projectId: string;
    shotId: string;
    kind: TakeKind;
    label?: string;
  }) => Promise<ProjectWorkspace>;
  importShotTake: (input: {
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
    projectId: string;
    episodeId: string;
    shotId: string;
  }) => Promise<{ ok: boolean; mediaPath?: string; reviewDigest?: string; durationSec?: number; message: string }>;

  // External web workflow pack export & drop-folder batch import
  exportExternalShotPack: (input: {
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
  getEpisodePreviewTimeline: (input: { projectId: string; episodeId: string }) => Promise<PreviewTimelineResult>;
  checkFfmpegStatus: () => Promise<FfmpegStatus>;
  preflightExportEpisode: (input: {
    projectId: string;
    episodeId: string;
  }) => Promise<ExportPreflightReport>;
  exportEpisodeVideo: (input: {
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
    selected: { batch: string; name: string; sha256: string }[],
  ) => Promise<{ restored: number; skipped: number }>;

  // Model center & OAuth (global.db)
  getModelCenter: () => Promise<ModelCenterSnapshot>;
  saveProviderConfig: (input: SaveProviderConfigInput) => Promise<ProviderConfigView>;
  deleteProviderConfig: (providerId: string) => Promise<{ ok: boolean }>;
  updateModelRouting: (routing: ModelRouting) => Promise<ModelRouting>;
  testProviderConnection: (providerId: string, localGoogleLabel?: string) => Promise<ProviderTestResult>;
  fetchProviderModels: (providerId: string) => Promise<FetchModelsResult>;
  refreshChatGptModels: () => Promise<FetchModelsResult>;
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
  runEpisodeContentQc: (input: { projectId: string; episodeId: string; humanSignedOff?: boolean }) => Promise<EpisodeContentQcResult>;
  signOffEpisodeReview: (input: { projectId: string; episodeId: string }) => Promise<{ ok: boolean; snapshotDigest: string; workspace?: ProjectWorkspace; message: string }>;
  getBudgetOverview: (projectId: string) => Promise<ProjectBudgetOverview>;
  setProjectBudgetCap: (input: SetProjectBudgetCapInput) => Promise<BudgetSummaryView>;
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
  listShotFeedback: (input: { projectId: string; shotId: string }) => Promise<{
    items: Array<{ id: string; shotId: string; createdAt: string; note: string; episodeTimeSec?: number | null; sourceTimeSec?: number | null; authorRole?: string }>;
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
    anchor?: { episodeTimeSec: number; sourceTimeSec: number; expectedTakeId: string | null; expectedEpisodeDigest: string };
    projectId: string;
    episodeId: string;
    shotId: string;
    note: string;
  }) => Promise<{ ok: boolean; id: string }>;
  mediaUrl: (projectId: string, relativePath: string) => string;
  resolveDroppedFilePath?: (file: File) => string | null;
};

export const IPC_CHANNELS = {
  LIST_PROJECTS: "aivora:projects:list",
  CREATE_PROJECT: "aivora:projects:create",
  OPEN_DEMO_PROJECT: "aivora:projects:open-demo",
  OPEN_PROJECT: "aivora:projects:open",
  DELETE_PROJECT: "aivora:projects:delete",
  UPDATE_PROJECT_SETTINGS: "aivora:projects:update-settings",
  CREATE_EPISODE: "aivora:episodes:create",
  UPDATE_EPISODE: "aivora:episodes:update",
  CREATE_ASSET: "aivora:assets:create",
  UPDATE_ASSET: "aivora:assets:update",
  TOGGLE_ASSET_LOCK: "aivora:assets:toggle-lock",
  IMPORT_ASSET_IMAGE: "aivora:assets:import-image",
  SELECT_ASSET_CANDIDATE: "aivora:assets:select-candidate",
  CREATE_SHOT: "aivora:shots:create",
  MOVE_SHOT: "aivora:shots:move",
  DELETE_SHOT: "aivora:shots:delete",
  UPDATE_SHOT: "aivora:shots:update",
  SELECT_TAKE: "aivora:takes:select",
  ADD_SYNTHETIC_TAKE: "aivora:takes:add-synthetic",
  IMPORT_SHOT_TAKE: "aivora:takes:import-file",
  SHOT_EXTRACT_PREV_TAIL_FRAME: "aivora:shots:extract-prev-tail-frame",
  SHOT_IMPORT_END_FRAME: "aivora:shots:import-end-frame",
  SHOT_IMPORT_REF_VIDEO: "aivora:shots:import-ref-video",
  SHOT_PREVIEW_SEAM: "aivora:shots:preview-seam",
  EXPORT_EXTERNAL_PACK: "aivora:external:export-pack",
  SCAN_EXTERNAL_DROP: "aivora:external:scan-drop",
  COMMIT_EXTERNAL_DROP: "aivora:external:commit-drop",
  GET_DOWNLOAD_WATCH_STATE: "aivora:external:watch-state",
  CONFIGURE_DOWNLOAD_WATCH: "aivora:external:watch-configure",
  EXTERNAL_DOWNLOAD_EVENT: "aivora:external:download-detected",
  IMPORT_PROJECT_BGM: "aivora:bgm:import",
  LIST_BUILTIN_BGM: "aivora:bgm:list-builtin",
  APPLY_BUILTIN_BGM: "aivora:bgm:apply-builtin",
  UPDATE_EPISODE_BGM_CUES: "aivora:bgm:update-episode-cues",
  AUTO_PLAN_EPISODE_BGM: "aivora:bgm:auto-plan-episode",
  GENERATE_PROJECT_BGM: "aivora:bgm:generate",
  APPLY_PROJECT_BGM_CANDIDATE: "aivora:bgm:apply-candidate",
  DELETE_PROJECT_BGM_CANDIDATE: "aivora:bgm:delete-candidate",
  CLEAR_PROJECT_BGM: "aivora:bgm:clear",
  GET_EPISODE_PREVIEW_TIMELINE: "aivora:media:preview-timeline",
  CHECK_FFMPEG_STATUS: "aivora:media:ffmpeg-status",
  PREFLIGHT_EXPORT_EPISODE: "aivora:media:preflight-export",
  EXPORT_EPISODE_VIDEO: "aivora:media:export-episode",
  CANCEL_EPISODE_EXPORT: "aivora:media:cancel-export",
  EXPORT_PROGRESS_EVENT: "aivora:media:export-progress",
  DELIVERY_LOAD_QUEUE: "aivora:delivery:load-queue",
  DELIVERY_RUN_MULTI_EPISODE: "aivora:delivery:run-multi-episode",
  DELIVERY_RUN_CONTENT_QC: "aivora:delivery:run-content-qc",
  DELIVERY_SIGN_OFF_EPISODE: "aivora:delivery:sign-off-episode",
  BUDGET_GET_OVERVIEW: "aivora:budget:overview",
  BUDGET_SET_CAP: "aivora:budget:set-cap",
  BUDGET_RESUME_PLANNED: "aivora:budget:resume-planned",
  REVEAL_PATH: "aivora:shell:reveal-path",
  OPEN_EXTERNAL_URL: "aivora:shell:open-external-url",
  EXPORT_ARCHIVE: "aivora:archive:export",
  IMPORT_ARCHIVE: "aivora:archive:import",
  CLEAN_UNREFERENCED_ASSETS: "aivora:maintenance:clean-assets",
  PREVIEW_ASSET_CLEANUP: "aivora:maintenance:preview-assets",
  LIST_QUARANTINED_ASSETS: "aivora:maintenance:list-quarantined-assets",
  RESTORE_QUARANTINED_ASSETS: "aivora:maintenance:restore-quarantined-assets",
  GET_MODEL_CENTER: "aivora:models:get",
  SAVE_PROVIDER_CONFIG: "aivora:models:save-provider",
  DELETE_PROVIDER_CONFIG: "aivora:models:delete-provider",
  UPDATE_MODEL_ROUTING: "aivora:models:update-routing",
  TEST_PROVIDER: "aivora:models:test-provider",
  FETCH_PROVIDER_MODELS: "aivora:models:fetch-models",
  UPDATE_OAUTH_MODELS: "aivora:oauth:update-models",
  REFRESH_CHATGPT_MODELS: "aivora:oauth:refresh-chatgpt-models",
  OAUTH_START_LOGIN: "aivora:oauth:start",
  OAUTH_DISCONNECT: "aivora:oauth:disconnect",
  SCREENWRITER_PROPOSE_DRAFT: "aivora:screenwriter:propose-draft",
  SCREENWRITER_PROPOSE_OUTLINE: "aivora:screenwriter:propose-outline",
  SCREENWRITER_APPLY_OUTLINE: "aivora:screenwriter:apply-outline",
  DIRECTOR_PROPOSE: "aivora:director:propose",
  DIRECTOR_APPLY: "aivora:director:apply",
  DIRECTOR_UNDO: "aivora:director:undo",
  DIRECTOR_UNDO_STATE: "aivora:director:undo-state",
  SCRIPT_REVIEW_EPISODE: "aivora:director:review-episode",
  ACTION_POLISH_PROPOSE: "aivora:director:action-polish",
  PERFORMANCE_SHEET_PROPOSE: "aivora:director:performance-sheet",
  JOB_PREPARE_PLAN: "aivora:jobs:prepare-plan",
  JOB_CONFIRM_RUN: "aivora:jobs:confirm-run",
  JOB_RECOVER_UNKNOWN: "aivora:jobs:recover-unknown",
  JOB_LIST: "aivora:jobs:list",
  BATCH_PREPARE_PLAN: "aivora:batch:prepare-plan",
  BATCH_START_RUN: "aivora:batch:start-run",
  BATCH_PAUSE_RUN: "aivora:batch:pause-run",
  BATCH_GET_PROGRESS: "aivora:batch:get-progress",
  APP_FLUSH_BEFORE_CLOSE: "aivora:app:flush-before-close",
  APP_FLUSH_COMPLETE: "aivora:app:flush-complete",
  GET_APP_INFO: "aivora:app:info",
  ESTIMATE_EPISODE_FINOPS_SANDBOX: "aivora:budget:finops-sandbox",
  INSPECT_JIANYING_DRAFT_DIFF: "aivora:v3:inspect-jianying-draft-diff",
  APPLY_JIANYING_DRAFT_DIFF: "aivora:v3:apply-jianying-draft-diff",
  EXPORT_FCPXML_SRT_FALLBACK: "aivora:v3:export-fcpxml-srt-fallback",
  RUN_EPISODE_OVERSEAS_QC: "aivora:v3:run-episode-overseas-qc",
  GET_PROJECT_EXPORT_OPTIONS: "aivora:export:get-options",
  SAVE_PROJECT_EXPORT_OPTIONS: "aivora:export:save-options",
  LIST_SHOT_FEEDBACK: "aivora:shot:feedback-list",
  SAVE_SHOT_FEEDBACK: "aivora:shot:feedback-save",
  ...DIRECTOR_RECOVERY_CHANNELS,
  ...BUDGET_REVIEW_CHANNELS,
  ...V22_IPC_CHANNELS,
  ...V23_IPC_CHANNELS,
  ...V24_IPC_CHANNELS,
  ...SEAM_CONTINUATION_IPC_CHANNELS,
  ...SPATIAL_STAGE_IPC_CHANNELS,
  ...V3_IPC_CHANNELS,
  ...V33_EXPORT_IPC_CHANNELS,
  ...V33_DIRECTOR_IPC_CHANNELS,
  ...V33_SPATIAL_IPC_CHANNELS,
  ...V33_SAFETY_IPC_CHANNELS,
  ...V33_STORY_IPC_CHANNELS,
} as const;
