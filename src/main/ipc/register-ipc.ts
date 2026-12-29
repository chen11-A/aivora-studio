import { readProjectExportOptions } from "../storage/project-export-options";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { listManualSplitUndo } from "../storage/manual-split-journal";
import { registerImportHandlers } from "./register-import-ipc";
import { registerArchiveRelink } from "./register-archive-relink-ipc";
import { dialog, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { canRunAssetCleanup } from "./activity-tracker";
import { createGoogleLabelCheck } from "./google-label-check";
import { existsSync } from "node:fs";
import path from "node:path";
import { IPC_CHANNELS, type AssetCleanupCandidate, type ExportMode, type ExportProgressEvent } from "../../shared/ipc-contract";
import type { AssetKind, CreateProjectInput, UpdateAssetInput, UpdateEpisodeInput, UpdateProjectSettingsInput } from "../../shared/types/domain";
import type { BatchGenerationMode, BatchGenerationPlan, DirectorProposal, GenerationPlan } from "../../shared/types/jobs";
import type { ModelRouting, OAuthProviderId, SaveProviderConfigInput } from "../../shared/types/provider";
import type { OAuthManager } from "../auth/auth-manager";
import type { BatchJobScheduler } from "../jobs/batch-scheduler";
import type { GenerationJobQueue } from "../jobs/job-queue";
import type { ExportWriteGuard } from "../media/export-guard";
import { exportEpisodeToMp4 } from "../media/export-pipeline";
import { getEpisodePreviewTimeline } from "../media/preview-timeline";
import { verifiedRehearsalTimeline } from "../media/alternate-rehearsal";
import type { PreviewTimelineRequest } from "../../shared/preview-timeline";
import { preflightEpisodeExport } from "../media/export-preflight";
import { probeFfmpegStatus } from "../media/ffmpeg-locator";

import { testProviderConnectivity } from "../providers/openai-compat-adapter";
import type { DirectorService } from "../skills/director-service";
import type { GlobalConfigStore } from "../storage/global-store";
import { safeFolderSegment, type ProjectStore } from "../storage/project-store";

import { createAuthorizedIpcRegistrar } from "./ipc-helpers";
import { registerArchiveIpc } from "./register-archive-ipc";
import { registerBudgetIpcHandlers } from "./register-budget-ipc";
import { registerContinuityIpcHandlers } from "./register-continuity-ipc";
import { registerDeliveryIpcHandlers } from "./register-delivery-ipc";
import { ConfirmedVideoPacks } from "../media/confirmed-video-pack";
import { registerExternalAndModelExtraIpc } from "./register-external-ipc";
import { registerV3IpcHandlers } from "./register-v3-ipc";
import { registerV32IpcHandlers } from "./register-v32-ipc";
import { registerV33ExportIpcHandlers } from "./register-v33-export-ipc";
import { registerV33DirectorIpcHandlers } from "./register-v33-director-ipc";
import { registerV33SpatialIpcHandlers } from "./register-v33-spatial-ipc";
import { registerV33SafetyIpcHandlers } from "./register-v33-safety-ipc";
import { registerV33StoryIpcHandlers } from "./register-v33-story-ipc";
import type { V33IpcDeps } from "./v33-ipc-deps";
import { confirmFirstFrameCriticalReview, prepareFirstFrameCriticalReview } from "../jobs/first-frame-critical-review";
import type { FirstFrameCriticalKind } from "../../shared/first-frame-critical";
export function registerIpcHandlers(deps: {
  getWindow: () => BrowserWindow | null;
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  oauth: OAuthManager;
  director: DirectorService;
  jobQueue: GenerationJobQueue;
  batchScheduler: BatchJobScheduler;
  exportGuard: ExportWriteGuard;
  appVersion: string;
  fetcher?: typeof fetch;
}): void {
  const allowedRevealPaths = new Set<string>();
  const assertAuthorized = (event: IpcMainInvokeEvent) => {
    const win = deps.getWindow();
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error("未授权的 IPC 调用来源");
    }
  };
  const handle = createAuthorizedIpcRegistrar(assertAuthorized);
  handle(IPC_CHANNELS.CONFIRM_FIRST_FRAME_CRITICAL_REVIEW, (input: { projectId: string; shotId: string; acknowledged: FirstFrameCriticalKind[]; expectedDigest: string }) =>
    confirmFirstFrameCriticalReview(deps.projects, input.projectId, input.shotId, input.acknowledged, input.expectedDigest));
  handle(IPC_CHANNELS.PREPARE_FIRST_FRAME_CRITICAL_REVIEW, (input: { projectId: string; shotId: string }) =>
    prepareFirstFrameCriticalReview(deps.projects, input.projectId, input.shotId));
  handle(IPC_CHANNELS.GET_EPISODE_PREVIEW_TIMELINE, (input: PreviewTimelineRequest) =>
    input.rehearsal === undefined
      ? getEpisodePreviewTimeline({ workspace: deps.projects.openProject(input.projectId), episodeId: input.episodeId })
      : verifiedRehearsalTimeline(input, () => deps.projects.openProject(input.projectId)),
  );
  handle(IPC_CHANNELS.LIST_PROJECTS, () => deps.projects.listProjects());
  handle(IPC_CHANNELS.CREATE_PROJECT, (input: CreateProjectInput) =>
    deps.projects.createProject(input),
  );
  handle(IPC_CHANNELS.OPEN_DEMO_PROJECT, () => deps.projects.openDemoProject());
  handle(IPC_CHANNELS.OPEN_PROJECT, (projectId: string, options?: { restoreManualSplits?: boolean }) => {
    const ws = deps.projects.openProject(projectId);
    if (options?.restoreManualSplits !== true || ws.readOnlyReason) return ws;
    const manualSplitUndo = deps.projects.withProjectDb(projectId, db => listManualSplitUndo(db, projectId));
    return { ...ws, manualSplitUndo };
  });
  handle(IPC_CHANNELS.DELETE_PROJECT, (projectId: string) => {
    deps.projects.deleteProject(projectId);
    return { ok: true };
  });
  handle(IPC_CHANNELS.UPDATE_PROJECT_SETTINGS, (input: UpdateProjectSettingsInput) =>
    deps.projects.updateProjectSettings(input),
  );

  handle(IPC_CHANNELS.CREATE_EPISODE, (projectId: string, title?: string) =>
    deps.projects.createEpisode(projectId, title),
  );
  handle(IPC_CHANNELS.UPDATE_EPISODE, (input: UpdateEpisodeInput) =>
    deps.projects.updateEpisode(input),
  );
  handle(
    IPC_CHANNELS.CREATE_ASSET,
    (input: {
      projectId: string;
      kind: AssetKind;
      name: string;
      description?: string;
      voiceId?: string | null;
    }) => deps.projects.createAsset(input),
  );
  handle(IPC_CHANNELS.UPDATE_ASSET, (input: UpdateAssetInput) => deps.projects.updateAsset(input));
  handle(IPC_CHANNELS.TOGGLE_ASSET_LOCK, (projectId: string, assetId: string) =>
    deps.projects.toggleAssetLock(projectId, assetId),
  );
  const nativeVideoPacks = new ConfirmedVideoPacks(deps.projects, deps.jobQueue);
  registerImportHandlers(handle, deps, nativeVideoPacks);

  handle(IPC_CHANNELS.CHECK_FFMPEG_STATUS, () => probeFfmpegStatus({ forceRefresh: true }));

  handle(
    IPC_CHANNELS.PREFLIGHT_EXPORT_EPISODE,
    async (input: { projectId: string; episodeId: string }) => {
      const projectDir = deps.projects.resolveProjectDir(input.projectId);
      if (!projectDir) {
        return {
          ok: false,
          blockingIssues: ["找不到作品目录"],
          warnings: [],
          shortClips: [],
          freeSpaceMb: null,
        };
      }
      const workspace = deps.projects.openProject(input.projectId);
      return preflightEpisodeExport({ workspace, projectDir, episodeId: input.episodeId, projects: deps.projects });
    },
  );

  handle(IPC_CHANNELS.CANCEL_EPISODE_EXPORT, () => {
    const canceled = deps.exportGuard.cancelActiveExport();
    return {
      ok: canceled,
      message: canceled ? "正在中止 FFmpeg 并清理临时文件…" : "当前没有正在进行的导出任务",
    };
  });

  handle(
    IPC_CHANNELS.EXPORT_EPISODE_VIDEO,
    async (input: { projectId: string; episodeId: string; progressId?: string; runQc?: boolean; exportMode?: ExportMode; encoderPreference?: "auto" | "cpu_only"; aigcLabeling?: boolean; aigcLabelText?: string; autoRoomTone?: boolean }) => {
      const win = deps.getWindow();
      if (!win) return { ok: false, message: "窗口不可用" };
      if (deps.exportGuard.isExporting()) {
        return { ok: false, message: "当前已有成片正在导出，请稍候完成后再试。" };
      }
      const projectDir = deps.projects.resolveProjectDir(input.projectId);
      if (!projectDir) return { ok: false, message: "找不到作品目录" };
      const workspace = deps.projects.openProject(input.projectId);
      const episode = workspace.episodes.find((e) => e.id === input.episodeId);
      const orientTag = workspace.project.aspectRatio === "9:16" ? "竖屏9x16" : "横屏16x9";
      const modeTag = input.exportMode === "preview" ? "-试片" : "";
      const baseName = safeFolderSegment(`${workspace.project.name}-${episode?.title ?? "成片"}-${orientTag}${modeTag}`);
      let defaultPath = path.join(projectDir, "exports", `${baseName}.mp4`);
      for (let seq = 2; existsSync(defaultPath) && seq <= 99; seq += 1) {
        defaultPath = path.join(projectDir, "exports", `${baseName}_${String(seq).padStart(2, "0")}.mp4`);
      }

      const chosen = await dialog.showSaveDialog(win, {
        title: input.exportMode === "preview" ? "导出 MP4 试片" : "导出 MP4 成片",
        defaultPath,
        filters: [{ name: "MP4 视频", extensions: ["mp4"] }],
      });
      if (chosen.canceled || !chosen.filePath) return { ok: false, canceled: true, message: "已取消导出成片" };
      if (existsSync(path.resolve(chosen.filePath))) {
        return { ok: false, targetAlreadyExists: true, message: `目标文件「${path.basename(chosen.filePath)}」已存在，为防覆盖已有成片已拒绝写入；请另存为新文件名。` };
      }

      const emitProgress = (event: ExportProgressEvent) => {
        const w = deps.getWindow();
        if (w && !w.isDestroyed()) w.webContents.send(IPC_CHANNELS.EXPORT_PROGRESS_EVENT, { ...event, progressId: input.progressId });
      };
      const requestedMode: ExportMode = input.exportMode ?? "formal";
      try {
        if (requestedMode !== "formal" && requestedMode !== "preview") throw new Error("导出模式无效。");
        const current = deps.projects.openProject(input.projectId);
        const record = readProjectExportOptions(deps.projects, input.projectId);
        if (!episode || computeEpisodeExportSnapshotDigest(workspace, input.episodeId) !== computeEpisodeExportSnapshotDigest(current, input.episodeId) ||
            (Object.keys(record.options) as Array<keyof typeof record.options>).some(k => input[k] !== undefined && input[k] !== record.options[k]))
          throw new Error("分集或已保存的输出方案已变化，请刷新后确认。");
        const res = await deps.exportGuard.runGuarded((signal) =>
          exportEpisodeToMp4({
            workspace, projectDir, episodeId: input.episodeId, outputPath: chosen.filePath!,
            runQc: requestedMode === "formal" ? true : input.runQc, exportMode: requestedMode, ...record.options,
            expectedOptionsRevision: record.revision,
            requireHumanSignOff: requestedMode === "formal", projects: deps.projects, onProgress: emitProgress, signal,
          }),
        );
        if (res.ok && res.outputPath) allowedRevealPaths.add(path.resolve(res.outputPath));
        return res;
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  handle(IPC_CHANNELS.REVEAL_PATH, (filePath: string) => {
    const resolved = path.resolve(filePath);
    const root = path.resolve(deps.projects.getWorkspaceRoot());
    const rel = path.relative(root, resolved);
    const insideWorkspace = Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
    if (!allowedRevealPaths.has(resolved) && !insideWorkspace) {
      throw new Error("拒绝打开工作区或本次导出范围以外的文件路径");
    }
    shell.showItemInFolder(resolved);
    return { ok: true };
  });

  registerArchiveIpc(handle, deps, allowedRevealPaths);
  registerArchiveRelink(handle, deps);

  handle(IPC_CHANNELS.GET_MODEL_CENTER, () => deps.globalConfig.getSnapshot());
  handle(IPC_CHANNELS.SAVE_PROVIDER_CONFIG, (input: SaveProviderConfigInput) =>
    deps.globalConfig.saveProvider(input),
  );
  handle(IPC_CHANNELS.DELETE_PROVIDER_CONFIG, (providerId: string) => {
    deps.globalConfig.deleteProvider(providerId);
    return { ok: true };
  });
  handle(IPC_CHANNELS.UPDATE_MODEL_ROUTING, (routing: Partial<ModelRouting>, revision?: string, suggestions?: boolean) => {
    if (!revision || typeof revision !== "string") throw new Error("请刷新模型中心再确认分配。");
    return deps.globalConfig.updateRouting(routing, revision, suggestions === true);
  },
  );
  const checkLabel = createGoogleLabelCheck(deps.globalConfig);
  handle(IPC_CHANNELS.TEST_PROVIDER, async (providerId: string, localGoogleLabel?: string) => {
    if (localGoogleLabel !== undefined) return checkLabel(providerId, localGoogleLabel);
    const creds = deps.globalConfig.getProviderCredentials(providerId, "catalog");
    if (!creds) {
      return { ok: false, providerId, latencyMs: 0, message: "找不到指定厂家配置" };
    }
    const res = await testProviderConnectivity(
      {
        providerId,
        protocol: creds.view.protocol,
        baseUrl: creds.view.baseUrl,
        models: creds.view.models,
        apiKey: creds.apiKey,
        secondaryKey: creds.secondaryKey,
      },
      deps.fetcher,
    );
    if (deps.globalConfig.recordProviderTestResultIfUnchanged(providerId, creds, res.ok, res.message)) {
      return res;
    }
    return { ok: false, providerId, latencyMs: res.latencyMs, message: "连接配置已变更，请重新测试当前地址、模型和密钥。" };
  });
  handle(IPC_CHANNELS.OAUTH_START_LOGIN, (providerId: OAuthProviderId) =>
    deps.oauth.startLogin(providerId),
  );
  handle(IPC_CHANNELS.REFRESH_CHATGPT_MODELS, () => deps.oauth.refreshChatGptModels());
  handle(IPC_CHANNELS.REFRESH_OAUTH_MODELS, (providerId: OAuthProviderId) => deps.oauth.refreshOAuthModels(providerId));
  handle(IPC_CHANNELS.OAUTH_DISCONNECT, (providerId: OAuthProviderId) =>
    deps.oauth.disconnect(providerId),
  );

  handle(IPC_CHANNELS.PREVIEW_ASSET_CLEANUP, (projectId: string) => {
    if (!canRunAssetCleanup(deps.exportGuard.isExporting())) {
      return { ok: false, candidates: [], message: "仍有本地处理任务运行，请等待结束后再预览清理。" };
    }
    try {
      const result = deps.projects.cleanUnreferencedAssets(projectId, undefined, true);
      return { ok: true, candidates: result.candidates, message: result.candidates.length ? "请核对拟处理文件。" : "没有可清理文件。" };
    } catch {
      return { ok: false, candidates: [], message: "无法完成安全扫描，请检查素材目录和访问权限后重试。" };
    }
  });
  handle(IPC_CHANNELS.CLEAN_UNREFERENCED_ASSETS, (projectId: string, approved?: AssetCleanupCandidate[]) => {
    if (!canRunAssetCleanup(deps.exportGuard.isExporting())) {
      return { ok: false, removedFiles: 0, freedBytes: 0, message: "仍有本地处理任务运行，请等待结束后再清理。" };
    }
    if (!Array.isArray(approved) || !approved.length || approved.length > 20000)
      return { ok: false, removedFiles: 0, freedBytes: 0, message: "请先预览并确认清理文件列表" };
    try {
      const result = deps.projects.cleanUnreferencedAssets(projectId, approved);
      if (result.scanIssue) return { ...result, ok: false, message: result.scanIssue };
      return { ok: true, ...result, message: `已处理 ${result.removedFiles} 项，跳过 ${result.skipped} 项；隔离素材可在作品菜单预览并恢复。` };
    } catch {
      return { ok: false, removedFiles: 0, freedBytes: 0, message: "清理未完成，请检查隔离区并重新预览。" };
    }
  });
  handle(IPC_CHANNELS.LIST_QUARANTINED_ASSETS, (projectId: string) => deps.projects.listQuarantinedAssets(projectId));
  handle(IPC_CHANNELS.RESTORE_QUARANTINED_ASSETS, (projectId: string, selected: { batch: string; name: string; sha256: string; fileKey: string }[]) => deps.projects.restoreQuarantinedAssets(projectId, selected));

  handle(IPC_CHANNELS.SCREENWRITER_PROPOSE_DRAFT,
    (input: import("../../shared/screenplay-writing").ScreenplayDraftInput) => deps.director.proposeScreenplayDraft(input));

  handle(
    IPC_CHANNELS.SCREENWRITER_PROPOSE_OUTLINE,
    (input: { projectId: string; rawText: string; defaultTitle?: string }) =>
      deps.director.proposeScreenwriterOutline(input),
  );
  handle(
    IPC_CHANNELS.SCREENWRITER_APPLY_OUTLINE,
    (input: {
      projectId: string;
      outline: import("../../shared/types/story-pipeline").ScreenwriterOutlineProposal;
      replaceEmptyFirstEpisode?: boolean;
      replaceEpisodeId?: string | null;
    expectedScriptText?: string;
    }) => deps.director.applyScreenwriterOutline(input),
  );
  handle(
    IPC_CHANNELS.DIRECTOR_PROPOSE,
    (input: import("../../shared/director-web-handoff").DirectorSplitInput) => deps.director.proposeSplit(input),
  );
  handle(
    IPC_CHANNELS.DIRECTOR_APPLY,
    (input: { projectId: string; episodeId: string; proposal: DirectorProposal; allowIncompleteEnding?: boolean }) =>
      deps.director.applyProposal(input),
  );
  handle(IPC_CHANNELS.DIRECTOR_UNDO, (input: { projectId: string; undoToken: string }) =>
    deps.director.undoApply(input),
  );
  handle(
    IPC_CHANNELS.DIRECTOR_UNDO_STATE,
    (input: { projectId: string; episodeId: string }) => ({
      undoToken: deps.director.getLatestUndoToken(input.projectId, input.episodeId),
    }),
  );
  handle(
    IPC_CHANNELS.SCRIPT_REVIEW_EPISODE,
    (input: { projectId: string; episodeId: string; softTargetShotsPerScene?: number }) =>
      deps.director.reviewEpisode(input),
  );
  handle(IPC_CHANNELS.ACTION_POLISH_PROPOSE, (input: { projectId: string; shotId: string }) =>
    deps.director.proposeActionPolish(input),
  );
  handle(
    IPC_CHANNELS.PERFORMANCE_SHEET_PROPOSE,
    (input: { projectId: string; shotId: string; profile?: import("../../shared/types/performance-sheet").PerformanceProfile }) =>
      deps.director.proposePerformanceSheet(input),
  );
  handle(
    IPC_CHANNELS.JOB_PREPARE_PLAN,
    (input: { flowExportOnly?: boolean; projectId: string; shotId: string; assetId?: string; kind: "image" | "video" | "speech"; targetRole?: import("../../shared/types/jobs").ImageTargetRole; qualityTier?: "draft" | "final" }) =>
      nativeVideoPacks.remember(deps.jobQueue.preparePlan(input)),
  );
  handle(IPC_CHANNELS.JOB_CONFIRM_RUN, (plan: GenerationPlan) => deps.jobQueue.confirmAndRun(plan));
  handle(
    IPC_CHANNELS.JOB_RECOVER_UNKNOWN,
    (input: { projectId: string; jobId: string; remoteTaskId?: string }) =>
      deps.jobQueue.recoverUnknownJob(input),
  );
  handle(IPC_CHANNELS.JOB_LIST, (projectId: string) => deps.jobQueue.listJobs(projectId));

  handle(
    IPC_CHANNELS.BATCH_PREPARE_PLAN,
    (input: { projectId: string; episodeId: string; mode: BatchGenerationMode; qualityTier?: "draft" | "final"; onlyUpgradeDrafts?: boolean; shotIds?: string[]; forceCandidates?: boolean }) =>
      deps.batchScheduler.prepareBatchPlan(input),
  );
  handle(IPC_CHANNELS.BATCH_START_RUN, (plan: BatchGenerationPlan) =>
    deps.batchScheduler.startBatchRun(plan),
  );
  handle(IPC_CHANNELS.BATCH_PAUSE_RUN, (projectId: string) => deps.batchScheduler.pause(projectId));
  handle(IPC_CHANNELS.BATCH_GET_PROGRESS, (projectId: string) =>
    deps.batchScheduler.getProgress(projectId),
  );

  handle(IPC_CHANNELS.GET_APP_INFO, () => ({
    version: deps.appVersion,
    workspaceRoot: deps.projects.getWorkspaceRoot(),
    sqliteEngine: "node:sqlite",
    platform: process.platform,
  }));

  registerExternalAndModelExtraIpc({
    nativeVideoPacks,
    projects: deps.projects, globalConfig: deps.globalConfig, getWindow: deps.getWindow, allowedRevealPaths, assertAuthorized, fetcher: deps.fetcher,
  });
  registerDeliveryIpcHandlers({ projects: deps.projects, allowedRevealPaths, assertAuthorized });
  registerBudgetIpcHandlers({ projects: deps.projects, jobs: deps.jobQueue, assertAuthorized });
  registerContinuityIpcHandlers({ projects: deps.projects, globalConfig: deps.globalConfig, jobQueue: deps.jobQueue, fetcher: deps.fetcher, allowedRevealPaths, getWindow: deps.getWindow, assertAuthorized });
  registerV3IpcHandlers({ projects: deps.projects, globalConfig: deps.globalConfig, oauth: deps.oauth, jobQueue: deps.jobQueue, getWindow: deps.getWindow, allowedRevealPaths, assertAuthorized, fetcher: deps.fetcher });
  registerV32IpcHandlers({ projects: deps.projects, director: deps.director, assertAuthorized });
  const v33Deps: V33IpcDeps = {
    projects: deps.projects,
    globalConfig: deps.globalConfig,
    oauth: deps.oauth,
    jobQueue: deps.jobQueue,
    director: deps.director,
    getWindow: deps.getWindow,
    allowedRevealPaths,
    assertAuthorized,
    fetcher: deps.fetcher,
  };
  registerV33ExportIpcHandlers(v33Deps);
  registerV33DirectorIpcHandlers(v33Deps);
  registerV33SpatialIpcHandlers(v33Deps);
  registerV33SafetyIpcHandlers(v33Deps);
  registerV33StoryIpcHandlers(v33Deps);
}
