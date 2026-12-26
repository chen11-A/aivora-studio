import { IPC_CHANNELS, type AivoraDesktopApi } from "./ipc-contract";
import { V33_EXPORT_INVOKE_SPEC } from "./types/v33-export-ipc";
import { V33_DIRECTOR_INVOKE_SPEC } from "./types/v33-director-ipc";
import { V33_SPATIAL_INVOKE_SPEC } from "./types/v33-spatial-ipc";
import { V33_SAFETY_INVOKE_SPEC } from "./types/v33-safety-ipc";
import { V33_STORY_INVOKE_SPEC } from "./types/v33-story-ipc";

export type IpcChannelValue = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

export type IpcEventMethodName =
  | "onExternalDownloadDetected"
  | "onExportProgress"
  | "onFlushBeforeClose"
  | "onWorkspaceExternalChanged";

export type IpcLocalOrSendMethodName =
  | "notifyFlushComplete"
  | "mediaUrl"
  | "resolveDroppedFilePath";

export type IpcInvokeMethodName = Exclude<
  keyof AivoraDesktopApi,
  IpcEventMethodName | IpcLocalOrSendMethodName
>;

/**
 * Pure zero-dependency declarative table mapping every `AivoraDesktopApi` request/response
 * method to its canonical `IPC_CHANNELS` identifier.
 *
 * - Safe to import inside Electron's sandboxed preload script (zero `zod` or Node-only imports).
 * - Exhaustively checked by TypeScript against `AivoraDesktopApi` so adding any new API method
 *   without wiring its IPC channel fails `pnpm typecheck` at compile time.
 */
export const IPC_INVOKE_SPEC: Record<IpcInvokeMethodName, IpcChannelValue> = {
  listProjects: IPC_CHANNELS.LIST_PROJECTS,
  createProject: IPC_CHANNELS.CREATE_PROJECT,
  openDemoProject: IPC_CHANNELS.OPEN_DEMO_PROJECT,
  openProject: IPC_CHANNELS.OPEN_PROJECT,
  deleteProject: IPC_CHANNELS.DELETE_PROJECT,
  updateProjectSettings: IPC_CHANNELS.UPDATE_PROJECT_SETTINGS,
  createEpisode: IPC_CHANNELS.CREATE_EPISODE,
  updateEpisode: IPC_CHANNELS.UPDATE_EPISODE,
  createAsset: IPC_CHANNELS.CREATE_ASSET,
  updateAsset: IPC_CHANNELS.UPDATE_ASSET,
  toggleAssetLock: IPC_CHANNELS.TOGGLE_ASSET_LOCK,
  importAssetImage: IPC_CHANNELS.IMPORT_ASSET_IMAGE,
  selectAssetCandidate: IPC_CHANNELS.SELECT_ASSET_CANDIDATE,
  createShot: IPC_CHANNELS.CREATE_SHOT,
  moveShot: IPC_CHANNELS.MOVE_SHOT,
  deleteShot: IPC_CHANNELS.DELETE_SHOT,
  updateShot: IPC_CHANNELS.UPDATE_SHOT,
  selectTake: IPC_CHANNELS.SELECT_TAKE,
  addSyntheticTake: IPC_CHANNELS.ADD_SYNTHETIC_TAKE,
  importShotTake: IPC_CHANNELS.IMPORT_SHOT_TAKE,
  extractPrevShotTailFrame: IPC_CHANNELS.SHOT_EXTRACT_PREV_TAIL_FRAME,
  previewShotSeam: IPC_CHANNELS.SHOT_PREVIEW_SEAM,
  analyzeSeamContinuation: IPC_CHANNELS.SEAM_ANALYZE_CONTINUATION,
  exportSeamFlowPack: IPC_CHANNELS.SEAM_EXPORT_FLOW_PACK,
  submitSeamApiContinuation: IPC_CHANNELS.SEAM_SUBMIT_API,
  importSeamCandidate: IPC_CHANNELS.SEAM_IMPORT_CANDIDATE,
  previewSeamCandidate: IPC_CHANNELS.SEAM_PREVIEW_CANDIDATE,
  adoptSeamCandidate: IPC_CHANNELS.SEAM_ADOPT_CANDIDATE,
  importShotEndFrame: IPC_CHANNELS.SHOT_IMPORT_END_FRAME,
  importShotReferenceVideo: IPC_CHANNELS.SHOT_IMPORT_REF_VIDEO,
  exportExternalShotPack: IPC_CHANNELS.EXPORT_EXTERNAL_PACK,
  scanExternalDropFolder: IPC_CHANNELS.SCAN_EXTERNAL_DROP,
  commitExternalDropImport: IPC_CHANNELS.COMMIT_EXTERNAL_DROP,
  getDownloadWatchState: IPC_CHANNELS.GET_DOWNLOAD_WATCH_STATE,
  configureDownloadWatch: IPC_CHANNELS.CONFIGURE_DOWNLOAD_WATCH,
  importProjectBgm: IPC_CHANNELS.IMPORT_PROJECT_BGM,
  listBuiltinBgm: IPC_CHANNELS.LIST_BUILTIN_BGM,
  applyBuiltinBgm: IPC_CHANNELS.APPLY_BUILTIN_BGM,
  updateEpisodeBgmCues: IPC_CHANNELS.UPDATE_EPISODE_BGM_CUES,
  autoPlanEpisodeBgm: IPC_CHANNELS.AUTO_PLAN_EPISODE_BGM,
  generateProjectBgm: IPC_CHANNELS.GENERATE_PROJECT_BGM,
  applyProjectBgmCandidate: IPC_CHANNELS.APPLY_PROJECT_BGM_CANDIDATE,
  deleteProjectBgmCandidate: IPC_CHANNELS.DELETE_PROJECT_BGM_CANDIDATE,
  clearProjectBgm: IPC_CHANNELS.CLEAR_PROJECT_BGM,
  getEpisodePreviewTimeline: IPC_CHANNELS.GET_EPISODE_PREVIEW_TIMELINE,
  checkFfmpegStatus: IPC_CHANNELS.CHECK_FFMPEG_STATUS,
  preflightExportEpisode: IPC_CHANNELS.PREFLIGHT_EXPORT_EPISODE,
  exportEpisodeVideo: IPC_CHANNELS.EXPORT_EPISODE_VIDEO,
  cancelEpisodeExport: IPC_CHANNELS.CANCEL_EPISODE_EXPORT,
  revealPathInFolder: IPC_CHANNELS.REVEAL_PATH,
  openExternalUrl: IPC_CHANNELS.OPEN_EXTERNAL_URL,
  exportProjectArchive: IPC_CHANNELS.EXPORT_ARCHIVE,
  importProjectArchive: IPC_CHANNELS.IMPORT_ARCHIVE,
  cleanUnreferencedAssets: IPC_CHANNELS.CLEAN_UNREFERENCED_ASSETS,
  previewAssetCleanup: IPC_CHANNELS.PREVIEW_ASSET_CLEANUP,
  listQuarantinedAssets: IPC_CHANNELS.LIST_QUARANTINED_ASSETS,
  restoreQuarantinedAssets: IPC_CHANNELS.RESTORE_QUARANTINED_ASSETS,
  getModelCenter: IPC_CHANNELS.GET_MODEL_CENTER,
  saveProviderConfig: IPC_CHANNELS.SAVE_PROVIDER_CONFIG,
  deleteProviderConfig: IPC_CHANNELS.DELETE_PROVIDER_CONFIG,
  updateModelRouting: IPC_CHANNELS.UPDATE_MODEL_ROUTING,
  testProviderConnection: IPC_CHANNELS.TEST_PROVIDER,
  fetchProviderModels: IPC_CHANNELS.FETCH_PROVIDER_MODELS,
  updateOAuthModels: IPC_CHANNELS.UPDATE_OAUTH_MODELS,
  refreshChatGptModels: IPC_CHANNELS.REFRESH_CHATGPT_MODELS,
  oauthStartLogin: IPC_CHANNELS.OAUTH_START_LOGIN,
  oauthDisconnect: IPC_CHANNELS.OAUTH_DISCONNECT,
  proposeScreenplayDraft: IPC_CHANNELS.SCREENWRITER_PROPOSE_DRAFT,
  proposeScreenwriterOutline: IPC_CHANNELS.SCREENWRITER_PROPOSE_OUTLINE,
  applyScreenwriterOutline: IPC_CHANNELS.SCREENWRITER_APPLY_OUTLINE,
  proposeDirectorSplit: IPC_CHANNELS.DIRECTOR_PROPOSE,
  applyDirectorProposal: IPC_CHANNELS.DIRECTOR_APPLY,
  undoDirectorApply: IPC_CHANNELS.DIRECTOR_UNDO,
  getDirectorUndoState: IPC_CHANNELS.DIRECTOR_UNDO_STATE,
  reviewEpisodeShots: IPC_CHANNELS.SCRIPT_REVIEW_EPISODE,
  proposeActionPolish: IPC_CHANNELS.ACTION_POLISH_PROPOSE,
  proposePerformanceSheet: IPC_CHANNELS.PERFORMANCE_SHEET_PROPOSE,
  prepareGenerationPlan: IPC_CHANNELS.JOB_PREPARE_PLAN,
  confirmAndRunJob: IPC_CHANNELS.JOB_CONFIRM_RUN,
  recoverUnknownJob: IPC_CHANNELS.JOB_RECOVER_UNKNOWN,
  listProjectJobs: IPC_CHANNELS.JOB_LIST,
  prepareBatchPlan: IPC_CHANNELS.BATCH_PREPARE_PLAN,
  startBatchRun: IPC_CHANNELS.BATCH_START_RUN,
  pauseBatchRun: IPC_CHANNELS.BATCH_PAUSE_RUN,
  getBatchProgress: IPC_CHANNELS.BATCH_GET_PROGRESS,
  getAppInfo: IPC_CHANNELS.GET_APP_INFO,
  loadDeliveryQueue: IPC_CHANNELS.DELIVERY_LOAD_QUEUE,
  runMultiEpisodeDelivery: IPC_CHANNELS.DELIVERY_RUN_MULTI_EPISODE,
  runEpisodeContentQc: IPC_CHANNELS.DELIVERY_RUN_CONTENT_QC,
  signOffEpisodeReview: IPC_CHANNELS.DELIVERY_SIGN_OFF_EPISODE,
  getBudgetOverview: IPC_CHANNELS.BUDGET_GET_OVERVIEW,
  setProjectBudgetCap: IPC_CHANNELS.BUDGET_SET_CAP,
  resumePlannedLedger: IPC_CHANNELS.BUDGET_RESUME_PLANNED,
  buildTurnaroundPrompt: IPC_CHANNELS.CREATIVE_TURNAROUND_PROMPT,
  buildGridKeyframePrompt: IPC_CHANNELS.CREATIVE_GRID_PROMPT,
  splitGridImageAndAssign: IPC_CHANNELS.CREATIVE_SPLIT_GRID_AND_ASSIGN,
  listSkillTemplates: IPC_CHANNELS.SKILLS_LIST,
  saveSkillTemplate: IPC_CHANNELS.SKILLS_SAVE,
  setActiveProjectSkills: IPC_CHANNELS.SKILLS_SET_ACTIVE,
  getAudioWaveformPeaks: IPC_CHANNELS.MEDIA_AUDIO_WAVEFORM,
  updateEpisodeSoundscape: IPC_CHANNELS.EPISODE_UPDATE_SOUNDSCAPE,
  listSharedLibraryAssets: IPC_CHANNELS.SHARED_LIB_LIST,
  saveAssetToSharedLibrary: IPC_CHANNELS.SHARED_LIB_SAVE_ASSET,
  importSharedAssetToProject: IPC_CHANNELS.SHARED_LIB_IMPORT_TO_PROJECT,
  deleteSharedLibraryAsset: IPC_CHANNELS.SHARED_LIB_DELETE,
  getMcpServerStatus: IPC_CHANNELS.MCP_STATUS,
  startMcpServer: IPC_CHANNELS.MCP_START,
  stopMcpServer: IPC_CHANNELS.MCP_STOP,
  applyMcpChange: IPC_CHANNELS.MCP_APPLY_CHANGE,
  rejectMcpChange: IPC_CHANNELS.MCP_REJECT_CHANGE,
  undoMcpChange: IPC_CHANNELS.MCP_UNDO_CHANGE,
  getMcpSharedThumbnail: IPC_CHANNELS.MCP_SHARED_THUMBNAIL,
  updateEpisodeColorGrade: IPC_CHANNELS.EPISODE_UPDATE_COLOR_GRADE,
  reorderEpisodeShots: IPC_CHANNELS.SHOT_REORDER,
  splitShotAtTime: IPC_CHANNELS.SHOT_SPLIT,
  unsplitShot: IPC_CHANNELS.SHOT_UNSPLIT,
  duplicateShot: IPC_CHANNELS.SHOT_DUPLICATE,
  autoAlignShotSubtitles: IPC_CHANNELS.SHOT_AUTO_ALIGN_SUBTITLES,
  importEpisodeSrtSubtitles: IPC_CHANNELS.EPISODE_IMPORT_SRT_SUBTITLES,
  setEpisodeSubtitleCues: IPC_CHANNELS.EPISODE_SET_SUBTITLE_CUES,
  probeHardwareEncoder: IPC_CHANNELS.MEDIA_PROBE_HW_ENCODER,
  exportFinishingPack: IPC_CHANNELS.MEDIA_EXPORT_FINISHING_PACK,
  bakeShotSpatialStage: IPC_CHANNELS.SPATIAL_STAGE_BAKE_SHOT,
  importSceneSpatialWorld: IPC_CHANNELS.SPATIAL_STAGE_IMPORT_WORLD,
  generateSceneSpatialWorld: IPC_CHANNELS.SPATIAL_STAGE_GENERATE_WORLD,
  syncShotDurationsToSpeech: IPC_CHANNELS.SYNC_SHOT_DURATIONS_TO_SPEECH,
  inspectShotVisuals: IPC_CHANNELS.INSPECT_SHOT_VISUALS,
  runLipSyncJob: IPC_CHANNELS.RUN_LIPSYNC_JOB,
  runStsVoiceSwap: IPC_CHANNELS.RUN_STS_VOICE_SWAP,
  applyColorMatch: IPC_CHANNELS.APPLY_COLOR_MATCH,
  retakeVideoSegment: IPC_CHANNELS.RETAKE_VIDEO_SEGMENT,
  inpaintFirstFrame: IPC_CHANNELS.INPAINT_FIRST_FRAME,
  exportJianyingDraft: IPC_CHANNELS.EXPORT_JIANYING_DRAFT,
  exportSpatialOpenPack: IPC_CHANNELS.EXPORT_SPATIAL_OPEN_PACK,
  translateEpisodeSubtitles: IPC_CHANNELS.TRANSLATE_EPISODE_SUBTITLES,
  importAssetVariantImage: IPC_CHANNELS.IMPORT_ASSET_VARIANT_IMAGE,
  cancelRunningJob: IPC_CHANNELS.CANCEL_RUNNING_JOB,
  getMediaFilmstrip: IPC_CHANNELS.GET_MEDIA_FILMSTRIP,
  listExternalInbox: IPC_CHANNELS.INBOX_LIST_ITEMS,
  assignExternalInboxItem: IPC_CHANNELS.INBOX_ASSIGN_ITEM,
  dismissExternalInboxItem: IPC_CHANNELS.INBOX_DISMISS_ITEM,
  updateTakeMeta: IPC_CHANNELS.TAKE_UPDATE_META,
  deleteCandidateTake: IPC_CHANNELS.TAKE_DELETE_CANDIDATE,
  listInterruptedDirectorScenes: IPC_CHANNELS.LIST_INTERRUPTED_DIRECTOR_SCENES,
  resolveInterruptedDirectorScene: IPC_CHANNELS.RESOLVE_INTERRUPTED_DIRECTOR_SCENE,
  listUnknownTextLedgerReviews: IPC_CHANNELS.LIST_UNKNOWN_TEXT_LEDGER,
  confirmUnknownTextLedgerReview: IPC_CHANNELS.CONFIRM_UNKNOWN_TEXT_LEDGER,
  estimateEpisodeFinOpsSandbox: IPC_CHANNELS.ESTIMATE_EPISODE_FINOPS_SANDBOX,
  inspectJianyingDraftDiff: IPC_CHANNELS.INSPECT_JIANYING_DRAFT_DIFF,
  applyJianyingDraftDiff: IPC_CHANNELS.APPLY_JIANYING_DRAFT_DIFF,
  exportFcpxmlSrtFallback: IPC_CHANNELS.EXPORT_FCPXML_SRT_FALLBACK,
  runEpisodeOverseasQc: IPC_CHANNELS.RUN_EPISODE_OVERSEAS_QC,
  getProjectExportOptions: IPC_CHANNELS.GET_PROJECT_EXPORT_OPTIONS,
  saveProjectExportOptions: IPC_CHANNELS.SAVE_PROJECT_EXPORT_OPTIONS,
  listShotFeedback: IPC_CHANNELS.LIST_SHOT_FEEDBACK,
  saveShotFeedback: IPC_CHANNELS.SAVE_SHOT_FEEDBACK,
  ...V33_EXPORT_INVOKE_SPEC,
  ...V33_DIRECTOR_INVOKE_SPEC,
  ...V33_SPATIAL_INVOKE_SPEC,
  ...V33_SAFETY_INVOKE_SPEC,
  ...V33_STORY_INVOKE_SPEC,
};

export const IPC_EVENT_SPEC: Record<
  IpcEventMethodName,
  { channel: IpcChannelValue; forwardPayload: boolean }
> = {
  onExternalDownloadDetected: {
    channel: IPC_CHANNELS.EXTERNAL_DOWNLOAD_EVENT,
    forwardPayload: true,
  },
  onExportProgress: {
    channel: IPC_CHANNELS.EXPORT_PROGRESS_EVENT,
    forwardPayload: true,
  },
  onFlushBeforeClose: {
    channel: IPC_CHANNELS.APP_FLUSH_BEFORE_CLOSE,
    forwardPayload: false,
  },
  onWorkspaceExternalChanged: {
    channel: IPC_CHANNELS.WORKSPACE_EXTERNAL_CHANGED,
    forwardPayload: true,
  },
};
