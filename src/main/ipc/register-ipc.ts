import { dialog, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { existsSync } from "node:fs";
import path from "node:path";
import { IPC_CHANNELS, type ExportMode, type ExportProgressEvent } from "../../shared/ipc-contract";
import type {
  AssetKind,
  CreateProjectInput,
  TakeKind,
  UpdateAssetInput,
  UpdateEpisodeInput,
  UpdateProjectSettingsInput,
  UpdateShotInput,
} from "../../shared/types/domain";
import type {
  BatchGenerationMode,
  BatchGenerationPlan,
  DirectorProposal,
  GenerationPlan,
} from "../../shared/types/jobs";
import type { ModelRouting, OAuthProviderId, SaveProviderConfigInput } from "../../shared/types/provider";
import type { OAuthManager } from "../auth/auth-manager";
import type { BatchJobScheduler } from "../jobs/batch-scheduler";
import type { GenerationJobQueue } from "../jobs/job-queue";
import type { ExportWriteGuard } from "../media/export-guard";
import { exportEpisodeToMp4 } from "../media/export-pipeline";
import { getEpisodePreviewTimeline } from "../media/preview-timeline";
import { preflightEpisodeExport } from "../media/export-preflight";
import { probeFfmpegStatus } from "../media/ffmpeg-locator";
import { probeFileDurationSec } from "../media/motion-filters";
import { preserveShotOriginalAudioBeforeVideoSwap } from "../media/preserve-original-audio";
import { testProviderConnectivity } from "../providers/openai-compat-adapter";
import type { DirectorService } from "../skills/director-service";
import type { GlobalConfigStore } from "../storage/global-store";
import { safeFolderSegment, type ProjectStore } from "../storage/project-store";
import { createAuthorizedIpcRegistrar, resolveOrPickOpenFile } from "./ipc-helpers";
import { registerBudgetIpcHandlers } from "./register-budget-ipc";
import { registerContinuityIpcHandlers } from "./register-continuity-ipc";
import { registerDeliveryIpcHandlers } from "./register-delivery-ipc";
import { registerExternalAndModelExtraIpc } from "./register-external-ipc";
import { registerV3IpcHandlers } from "./register-v3-ipc";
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
  handle(IPC_CHANNELS.GET_EPISODE_PREVIEW_TIMELINE, (input: { projectId: string; episodeId: string }) =>
    getEpisodePreviewTimeline({ workspace: deps.projects.openProject(input.projectId), episodeId: input.episodeId }),
  );
  handle(IPC_CHANNELS.LIST_PROJECTS, () => deps.projects.listProjects());
  handle(IPC_CHANNELS.CREATE_PROJECT, (input: CreateProjectInput) =>
    deps.projects.createProject(input),
  );
  handle(IPC_CHANNELS.OPEN_DEMO_PROJECT, () => deps.projects.openDemoProject());
  handle(IPC_CHANNELS.OPEN_PROJECT, (projectId: string) => deps.projects.openProject(projectId));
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
  const guardImport = async <T extends { ok: boolean; message: string }>(
    fallback: string,
    fn: () => Promise<T>,
  ): Promise<T | { ok: false; message: string }> => {
    try {
      return await fn();
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : fallback };
    }
  };
  handle(
    IPC_CHANNELS.IMPORT_ASSET_IMAGE,
    (input: { projectId: string; assetId: string; sourceFilePath?: string }) =>
      guardImport("导入参考图失败", async () => {
        const picked = await resolveOrPickOpenFile({
          sourceFilePath: input.sourceFilePath, getWindow: deps.getWindow,
          title: "选择角色或场景定妆参考图",
          filters: [{ name: "图片素材", extensions: ["png", "jpg", "jpeg", "webp"] }],
          cancelMessage: "已取消选择参考图",
        });
        if (!picked.ok) return { ok: false, message: picked.message };
        const asset = deps.projects.importAssetImageFromPath({
          projectId: input.projectId, assetId: input.assetId, sourceFilePath: picked.filePath,
        });
        const keptConfirmed =
          asset.lockedRef && asset.candidatePaths[0] && asset.candidatePaths[0] !== asset.mediaPath;
        return {
          ok: true, asset,
          message: keptConfirmed
            ? "新图片已加入候选列表，原已确认参考保持不变，请在右侧确认采用"
            : "定妆参考图已更新并保留历史候选",
        };
      }),
  );
  handle(
    IPC_CHANNELS.SELECT_ASSET_CANDIDATE,
    (input: { projectId: string; assetId: string; mediaPath: string }) =>
      deps.projects.selectAssetCandidate(input),
  );

  handle(
    IPC_CHANNELS.CREATE_SHOT,
    (input: { projectId: string; episodeId: string; sceneId: string; beforeShotId?: string | null }) =>
      deps.projects.createShot(input),
  );
  handle(
    IPC_CHANNELS.MOVE_SHOT,
    (input: { projectId: string; shotId: string; direction: "up" | "down" }) =>
      deps.projects.moveShot(input),
  );
  handle(IPC_CHANNELS.DELETE_SHOT, (input: { projectId: string; shotId: string }) =>
    deps.projects.deleteShot(input),
  );
  handle(IPC_CHANNELS.UPDATE_SHOT, (input: UpdateShotInput) => deps.projects.updateShot(input));
  handle(
    IPC_CHANNELS.SELECT_TAKE,
    async (input: {
      projectId: string;
      shotId: string;
      takeId: string;
      kind: TakeKind;
      keepOriginalAudio?: boolean;
    }) => {
      if (input.kind === "video" && input.keepOriginalAudio) {
        await preserveShotOriginalAudioBeforeVideoSwap({
          projects: deps.projects,
          projectId: input.projectId,
          shotId: input.shotId,
          incomingVideoTakeId: input.takeId,
          enforceDurationCheck: true,
        });
      }
      return deps.projects.selectTake(input);
    },
  );
  handle(
    IPC_CHANNELS.ADD_SYNTHETIC_TAKE,
    (input: { projectId: string; shotId: string; kind: TakeKind; label?: string }) =>
      deps.projects.addSyntheticTake(input),
  );
  handle(
    IPC_CHANNELS.IMPORT_SHOT_TAKE,
    (input: { projectId: string; shotId: string; kind: TakeKind; sourceFilePath?: string }) =>
      guardImport("导入本地素材失败", async () => {
        const picked = await resolveOrPickOpenFile({
          sourceFilePath: input.sourceFilePath, getWindow: deps.getWindow,
          title:
            input.kind === "video" ? "导入镜头视频作为新版本"
              : input.kind === "image" ? "导入镜头图片作为新版本" : "导入镜头对白配音",
          filters:
            input.kind === "video" ? [{ name: "视频素材", extensions: ["mp4", "webm", "mov", "m4v", "mkv"] }]
              : input.kind === "image" ? [{ name: "图片素材", extensions: ["png", "jpg", "jpeg", "webp"] }]
                : [{ name: "音频素材", extensions: ["mp3", "wav", "m4a", "aac", "ogg", "flac"] }],
          cancelMessage: "已取消导入素材",
        });
        if (!picked.ok) return { ok: false, message: picked.message };
        const durationSec =
          input.kind === "video" || input.kind === "speech"
            ? await probeFileDurationSec(picked.filePath, input.kind)
            : null;
        const workspace = deps.projects.importShotTakeFromPath({
          projectId: input.projectId, shotId: input.shotId, kind: input.kind,
          sourceFilePath: picked.filePath, durationSec,
        });
        const durNote = durationSec ? `（实测 ${durationSec}s）` : "";
        return { ok: true, workspace, message: `已导入本地素材${durNote}并设为当前选用版本` };
      }),
  );

  handle(IPC_CHANNELS.IMPORT_PROJECT_BGM, (projectId: string, sourceFilePath?: string) =>
    guardImport("导入背景音乐失败", async () => {
      const picked = await resolveOrPickOpenFile({
        sourceFilePath, getWindow: deps.getWindow, title: "选择项目背景音乐（BGM）",
        filters: [{ name: "音频文件", extensions: ["mp3", "wav", "m4a", "aac", "ogg", "flac"] }],
        cancelMessage: "已取消导入背景音乐",
      });
      if (!picked.ok) return { ok: false, message: picked.message };
      const workspace = deps.projects.importProjectBgmFromPath(projectId, picked.filePath);
      return { ok: true, workspace, message: "已导入背景音乐并绑定至配乐轨" };
    }),
  );

  handle(IPC_CHANNELS.CLEAR_PROJECT_BGM, (projectId: string) =>
    deps.projects.updateProjectSettings({ projectId, bgmAssetId: null }),
  );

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
      return preflightEpisodeExport({ workspace, projectDir, episodeId: input.episodeId });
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
    async (input: { projectId: string; episodeId: string; runQc?: boolean; exportMode?: ExportMode; encoderPreference?: "auto" | "cpu_only"; aigcLabeling?: boolean; aigcLabelText?: string; autoRoomTone?: boolean }) => {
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
        if (w && !w.isDestroyed()) w.webContents.send(IPC_CHANNELS.EXPORT_PROGRESS_EVENT, event);
      };
      const requestedMode: ExportMode = input.exportMode ?? "formal";
      try {
        const res = await deps.exportGuard.runGuarded((signal) =>
          exportEpisodeToMp4({
            workspace, projectDir, episodeId: input.episodeId, outputPath: chosen.filePath!,
            runQc: requestedMode === "formal" ? true : input.runQc, exportMode: requestedMode, encoderPreference: input.encoderPreference,
            aigcLabeling: input.aigcLabeling, aigcLabelText: input.aigcLabelText, autoRoomTone: input.autoRoomTone,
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

  handle(IPC_CHANNELS.EXPORT_ARCHIVE, async (projectId: string) => {
    const win = deps.getWindow();
    if (!win) return { ok: false, message: "窗口不可用" };
    const ws = deps.projects.openProject(projectId);
    const chosen = await dialog.showSaveDialog(win, {
      title: "导出工程备份包（含数据库与工程素材，不含 exports/ 成片）",
      defaultPath: `${ws.project.name}-备份.zip`,
      filters: [{ name: "AIVORA 工程备份", extensions: ["zip"] }],
    });
    if (chosen.canceled || !chosen.filePath) {
      return { ok: false, message: "已取消导出备份" };
    }
    try {
      await deps.projects.exportArchiveToPath(projectId, chosen.filePath);
      allowedRevealPaths.add(path.resolve(chosen.filePath));
      return { ok: true, path: chosen.filePath, message: "工程备份包已保存（含数据库与素材，不含外部导出成片）" };
    } catch (err) {
      return { ok: false, message: `导出工程备份失败：${err instanceof Error ? err.message : String(err)}` };
    }
  });

  handle(IPC_CHANNELS.IMPORT_ARCHIVE, async () => {
    const win = deps.getWindow();
    if (!win) return { ok: false, message: "窗口不可用" };
    const chosen = await dialog.showOpenDialog(win, {
      title: "导入工程备份包",
      properties: ["openFile"],
      filters: [{ name: "AIVORA 工程备份", extensions: ["zip"] }],
    });
    if (chosen.canceled || !chosen.filePaths[0]) {
      return { ok: false, canceled: true, message: "已取消导入" };
    }
    try {
      const project = await deps.projects.importArchiveFromPath(chosen.filePaths[0]);
      return { ok: true, project, message: `已导入作品「${project.project.name}」` };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { ok: false, canceled: false, message: `导入备份包失败（未写入任何工程，文件可能损坏或已截断）：${detail}` };
    }
  });

  handle(IPC_CHANNELS.GET_MODEL_CENTER, () => deps.globalConfig.getSnapshot());
  handle(IPC_CHANNELS.SAVE_PROVIDER_CONFIG, (input: SaveProviderConfigInput) =>
    deps.globalConfig.saveProvider(input),
  );
  handle(IPC_CHANNELS.DELETE_PROVIDER_CONFIG, (providerId: string) => {
    deps.globalConfig.deleteProvider(providerId);
    return { ok: true };
  });
  handle(IPC_CHANNELS.UPDATE_MODEL_ROUTING, (routing: ModelRouting) =>
    deps.globalConfig.updateRouting(routing),
  );
  handle(IPC_CHANNELS.TEST_PROVIDER, async (providerId: string) => {
    const creds = deps.globalConfig.getProviderCredentials(providerId);
    if (!creds) {
      return { ok: false, providerId, latencyMs: 0, message: "找不到指定厂家配置" };
    }
    const res = await testProviderConnectivity(
      {
        providerId,
        protocol: creds.view.protocol,
        baseUrl: creds.view.baseUrl,
        apiKey: creds.apiKey,
        secondaryKey: creds.secondaryKey,
      },
      deps.fetcher,
    );
    deps.globalConfig.recordProviderTestResult(providerId, res.ok, res.message);
    return res;
  });
  handle(IPC_CHANNELS.OAUTH_START_LOGIN, (providerId: OAuthProviderId) =>
    deps.oauth.startLogin(providerId),
  );
  handle(IPC_CHANNELS.OAUTH_DISCONNECT, (providerId: OAuthProviderId) =>
    deps.oauth.disconnect(providerId),
  );

  handle(IPC_CHANNELS.CLEAN_UNREFERENCED_ASSETS, (projectId: string) => {
    const res = deps.projects.cleanUnreferencedAssets(projectId);
    const kb = Math.round(res.freedBytes / 1024);
    return {
      ok: true,
      ...res,
      message:
        res.removedFiles > 0
          ? `已清理 ${res.removedFiles} 个未引用缓存文件，释放约 ${kb} KB（所有历史版本均已保留）`
          : "当前作品目录干净，没有未引用的孤儿缓存文件",
    };
  });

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
    (input: { projectId: string; shotId: string; assetId?: string; kind: "image" | "video" | "speech"; targetRole?: import("../../shared/types/jobs").ImageTargetRole }) =>
      deps.jobQueue.preparePlan(input),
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
    (input: { projectId: string; episodeId: string; mode: BatchGenerationMode }) =>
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
    projects: deps.projects, globalConfig: deps.globalConfig, oauth: deps.oauth, getWindow: deps.getWindow, allowedRevealPaths, assertAuthorized, fetcher: deps.fetcher,
  });
  registerDeliveryIpcHandlers({ projects: deps.projects, allowedRevealPaths, assertAuthorized });
  registerBudgetIpcHandlers({ projects: deps.projects, jobs: deps.jobQueue, assertAuthorized });
  registerContinuityIpcHandlers({ projects: deps.projects, globalConfig: deps.globalConfig, jobQueue: deps.jobQueue, fetcher: deps.fetcher, allowedRevealPaths, getWindow: deps.getWindow, assertAuthorized });
  registerV3IpcHandlers({ projects: deps.projects, globalConfig: deps.globalConfig, jobQueue: deps.jobQueue, getWindow: deps.getWindow, allowedRevealPaths, assertAuthorized, fetcher: deps.fetcher });
}
