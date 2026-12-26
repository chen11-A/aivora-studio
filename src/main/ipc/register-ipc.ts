import { dialog, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { canRunAssetCleanup } from "./activity-tracker";
import { createGoogleLabelCheck } from "./google-label-check";
import { existsSync } from "node:fs";
import path from "node:path";
import { IPC_CHANNELS, type AssetCleanupCandidate, type ExportMode, type ExportProgressEvent } from "../../shared/ipc-contract";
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
import { checkVideoFileCoverage } from "../media/source-coverage";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { isVideoMediaPath } from "../../shared/media-selection";
import { selectVideoPreservingAudio } from "../media/select-video-preserving-audio";
import { restoreVideoSelectionSnapshot } from "../storage/take-selection-history";
import type { TakeSelectionSnapshot } from "../../shared/take-selection-history";
import { testProviderConnectivity } from "../providers/openai-compat-adapter";
import type { DirectorService } from "../skills/director-service";
import type { GlobalConfigStore } from "../storage/global-store";
import { safeFolderSegment, type ProjectStore } from "../storage/project-store";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { createAuthorizedIpcRegistrar, resolveOrPickOpenFile } from "./ipc-helpers";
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
      candidateTiming?: import("../../shared/candidate-video-timing").CandidateVideoTiming;
      selectionRestore?: { expected: TakeSelectionSnapshot; target: TakeSelectionSnapshot };
    }) => {
      let verifiedDurationSec: number | undefined;
      if (input.selectionRestore) {
        if (input.kind !== "video" || input.selectionRestore.target.selectedVideoTakeId !== input.takeId) {
          throw new Error("视频恢复目标不匹配");
        }
        return restoreVideoSelectionSnapshot(deps.projects, {
          projectId: input.projectId,
          shotId: input.shotId,
          ...input.selectionRestore,
        });
      }
      if (input.candidateTiming && (input.kind !== "video" || !input.keepOriginalAudio)) {
        throw new Error("候选变速需与保留原声一起确认。");
      }
      if (input.kind === "video" && input.keepOriginalAudio) {
        return selectVideoPreservingAudio(deps.projects, input);
      }
      if (input.kind === "video") {
        const ws = deps.projects.openProject(input.projectId);
        const shot = ws.shots.find((item) => item.id === input.shotId);
        const take = ws.takes.find((item) => item.id === input.takeId && item.shotId === input.shotId && item.kind === "video");
        if (!shot || !take) throw new Error("指定的候选视频不存在。");
        if (isVideoMediaPath(take.mediaPath)) {
          const ff = await probeFfmpegStatus();
          const file = resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
          if (!ff.available || !ff.ffprobePath || !file) throw new Error("无法核验候选视频的画面与声音时长。");
          const problem = await checkVideoFileCoverage({
            workspace: ws,
            shot,
            file,
            ffprobePath: ff.ffprobePath,
            keepOriginalAudio: input.keepOriginalAudio,
          });
          if (problem) throw new Error(problem);
          verifiedDurationSec = (await probeFileDurationSec(file, "video")) ?? undefined;
        }
      }
      return deps.projects.selectTake({ ...input, verifiedDurationSec });
    },
  );
  handle(
    IPC_CHANNELS.ADD_SYNTHETIC_TAKE,
    (input: { projectId: string; shotId: string; kind: TakeKind; label?: string }) =>
      deps.projects.addSyntheticTake(input),
  );
  handle(
    IPC_CHANNELS.IMPORT_SHOT_TAKE,
    (input: { projectId: string; shotId: string; kind: TakeKind; sourceFilePath?: string; adoptImmediately?: boolean }) =>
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
        const current = deps.projects.openProject(input.projectId);
        const incomingHash = sha256FileSyncChunked(picked.filePath);
        if (current.takes.some((take) => take.rejected && take.mediaSha256 === incomingHash)) {
          return { ok: false, message: "这份素材已被拒绝，请选择不同素材；原记录仍在历史中。" };
        }
        const durationSec =
          input.kind === "video" || input.kind === "speech"
            ? await probeFileDurationSec(picked.filePath, input.kind)
            : null;
        if (input.kind === "video" && input.adoptImmediately === true) {
          const ws = deps.projects.openProject(input.projectId);
          const shot = ws.shots.find((item) => item.id === input.shotId);
          const ff = await probeFfmpegStatus();
          if (!shot || !ff.available || !ff.ffprobePath) throw new Error("无法核验导入视频的画面与声音时长。");
          const problem = await checkVideoFileCoverage({ workspace: ws, shot, file: picked.filePath, ffprobePath: ff.ffprobePath });
          if (problem) throw new Error(problem);
        }
        const workspace = deps.projects.importShotTakeFromPath({
          projectId: input.projectId, shotId: input.shotId, kind: input.kind,
          sourceFilePath: picked.filePath, durationSec, preserveExistingSelection: input.adoptImmediately !== true,
        });
        const durNote = durationSec ? `（实测 ${durationSec}s）` : "";
        return {
          ok: true,
          workspace,
          message: input.adoptImmediately === true
            ? `已导入本地素材${durNote}并设为当前选用版本`
            : `已导入本地素材${durNote}作为候选，原选版保持不变`,
        };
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

  registerArchiveIpc(handle, deps, allowedRevealPaths);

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
    const result = deps.projects.cleanUnreferencedAssets(projectId, undefined, true);
    return { ok: true, candidates: result.candidates, message: result.candidates.length ? "请核对拟处理文件。" : "没有可清理文件。" };
  });
  handle(IPC_CHANNELS.CLEAN_UNREFERENCED_ASSETS, (projectId: string, approved?: AssetCleanupCandidate[]) => {
    if (!canRunAssetCleanup(deps.exportGuard.isExporting())) {
      return { ok: false, removedFiles: 0, freedBytes: 0, message: "仍有本地处理任务运行，请等待结束后再清理。" };
    }
    if (approved !== undefined && (!Array.isArray(approved) || approved.length > 20000)) {
      throw new Error("请先预览并确认清理文件列表");
    }
    const result = deps.projects.cleanUnreferencedAssets(projectId, approved);
    return { ok: true, ...result, message: `已处理 ${result.removedFiles} 项，跳过 ${result.skipped} 项；隔离素材可在作品菜单预览并恢复。` };
  });
  handle(IPC_CHANNELS.LIST_QUARANTINED_ASSETS, (projectId: string) => deps.projects.listQuarantinedAssets(projectId));
  handle(IPC_CHANNELS.RESTORE_QUARANTINED_ASSETS, (projectId: string, selected: { batch: string; name: string; sha256: string }[]) => deps.projects.restoreQuarantinedAssets(projectId, selected));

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
  const nativeVideoPacks = new ConfirmedVideoPacks(deps.projects, deps.jobQueue);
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
