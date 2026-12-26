import { TailSelectionSchema } from "../../shared/tail-edit";
import { app, dialog, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import path from "node:path";
import { GEMINI_DIRECTOR_WEB_URL } from "../../shared/director-web-handoff";
import { type AivoraDesktopApi, IPC_CHANNELS } from "../../shared/ipc-contract";
import type { ExternalDropCommitInput } from "../../shared/types/external-pack";
import { listBuiltinBgmTracks } from "../media/builtin-audio";
import { DownloadFolderWatcher, getDefaultDownloadsDir } from "../media/download-watcher";
import {
  commitExternalDropImport,
  exportExternalShotPack,
  scanExternalDropFolder,
} from "../media/external-pack";
import { globalExternalReturnInbox } from "../media/external-return-inbox";
import { generateProjectBgmWithBudget } from "../jobs/paid-bgm-service";
import { fetchRemoteProviderModels } from "../providers/openai-compat-adapter";
import {
  applyBuiltinTrackToTarget,
  autoPlanEpisodeBgmCues,
  saveEpisodeBgmCues,
} from "../storage/bgm-cues-store";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";

const ALLOWED_EXTERNAL_HOSTS = new Set([
  "colab.research.google.com",
  "github.com",
  "flow.google.com",
  "labs.google",
]);

export type ExternalIpcDeps = {
  nativeVideoPacks?: import("../media/confirmed-video-pack").ConfirmedVideoPacks;
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  getWindow: () => BrowserWindow | null;
  allowedRevealPaths: Set<string>;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
  fetcher?: typeof fetch;
};

let activeDownloadWatcher: DownloadFolderWatcher | null = null;
let watchedProjectId: string | null = null;
const lastExportedDropDirByEpisode = new Map<string, string>();

export function getActiveDownloadWatchSnapshot(projectId?: string): { enabled: boolean; folderDir: string } {
  const st = activeDownloadWatcher?.getState();
  return {
    enabled: Boolean(st?.enabled && (!projectId || !watchedProjectId || projectId === watchedProjectId)),
    folderDir: st?.folderDir ?? getDefaultDownloadsDir(),
  };
}

export function stopDownloadFolderWatcher(): void {
  activeDownloadWatcher?.stop();
  activeDownloadWatcher = null;
}

export function registerExternalAndModelExtraIpc(deps: ExternalIpcDeps): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);

  let defaultDownloads = getDefaultDownloadsDir();
  try {
    defaultDownloads = app.getPath("downloads") || defaultDownloads;
  } catch {
    // fallback in test environments
  }

  stopDownloadFolderWatcher();
  const dataDir = app.getPath("userData");
  if (dataDir) deps.nativeVideoPacks?.configureNotes(path.join(dataDir,"app-data","flow-tasks"));
  if (dataDir) globalExternalReturnInbox.attach(path.join(dataDir, "app-data", "external-inbox.db"));
  activeDownloadWatcher = new DownloadFolderWatcher(
    defaultDownloads,
    (event) => {
      let inboxItemId: string;
      try {
        inboxItemId = globalExternalReturnInbox.enqueueDetectedDownload(event, watchedProjectId);
      } catch (error) {
        activeDownloadWatcher?.stop();
        console.error("外采收件箱保存失败，已暂停监听", error);
        dialog.showErrorBox("外采收件箱已暂停", "下载文件仍保留在原目录。请检查磁盘空间和权限，再手动导入回片。");
        return;
      }
      const w = deps.getWindow();
      if (w && !w.isDestroyed()) {
        w.webContents.send(IPC_CHANNELS.EXTERNAL_DOWNLOAD_EVENT, { ...event, inboxItemId });
      }
    },
    (sha256) => {
      if (!watchedProjectId) return false;
      try {
        const ws = deps.projects.openProject(watchedProjectId);
        return ws.takes.some((t) => t.mediaSha256 === sha256);
      } catch {
        return false;
      }
    },
  );
  app.once("before-quit", () => {
    stopDownloadFolderWatcher();
    globalExternalReturnInbox.close();
  });

  handle(IPC_CHANNELS.GET_DOWNLOAD_WATCH_STATE, () =>
    activeDownloadWatcher?.getState() ?? {
      enabled: false,
      folderDir: defaultDownloads,
      defaultDir: defaultDownloads,
    },
  );

  handle(
    IPC_CHANNELS.CONFIGURE_DOWNLOAD_WATCH,
    async (input: {
      enabled: boolean;
      folderDir?: string;
      pickFolder?: boolean;
      projectId?: string;
    }) => {
      let folderDir = input.folderDir;
      if (input.pickFolder) {
        const win = deps.getWindow();
        if (win) {
          const chosen = await dialog.showOpenDialog(win, {
            title: "选择自动监听下载目录（默认系统 Downloads）",
            defaultPath: activeDownloadWatcher?.getState().folderDir || defaultDownloads,
            properties: ["openDirectory"],
          });
          if (chosen.canceled) return activeDownloadWatcher!.getState();
          if (chosen.filePaths[0]) {
            folderDir = chosen.filePaths[0];
          }
        }
      }
      if (input.projectId && input.projectId !== watchedProjectId) {
        activeDownloadWatcher?.stop();
        watchedProjectId = input.projectId;
      }
      return (
        activeDownloadWatcher?.configure({ enabled: input.enabled, folderDir }) ?? {
          enabled: false,
          folderDir: defaultDownloads,
          defaultDir: defaultDownloads,
        }
      );
    },
  );

  handle(IPC_CHANNELS.OPEN_EXTERNAL_URL, async (rawUrl: string) => {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.toString() !== GEMINI_DIRECTOR_WEB_URL &&
          (parsed.protocol !== "https:" || !ALLOWED_EXTERNAL_HOSTS.has(parsed.hostname))) {
        return { ok: false, message: "仅允许打开受信任的官方外部文档、Gemini、Google Flow 或 Colab 页面" };
      }
      await shell.openExternal(parsed.toString());
      return { ok: true };
    } catch {
      return { ok: false, message: "无效的外部链接地址" };
    }
  });

  const refreshes = new Map<string, symbol>();
  handle(IPC_CHANNELS.FETCH_PROVIDER_MODELS, async (providerId: string) => {
    const creds = deps.globalConfig.getProviderCredentials(providerId, "catalog");
    if (!creds) {
      return { ok: false, models: [], message: "找不到指定厂家配置" };
    }
    const request = Symbol();
    refreshes.set(providerId, request);
    const res = await fetchRemoteProviderModels(
      {
        protocol: creds.view.protocol,
        purpose: creds.view.purpose,
        baseUrl: creds.view.baseUrl,
        apiKey: creds.apiKey,
      },
      deps.fetcher,
    );
    if (refreshes.get(providerId) !== request) return { ok: false, models: [], message: "已忽略较早的目录请求。" };
    refreshes.delete(providerId);
    if (!deps.globalConfig.saveProviderModelsIfUnchanged(creds, res.ok ? res.models : [], res.ok ? res.voiceIds : undefined)) {
      return { ok: false, models: [], message: "连接配置已更改，已忽略旧目录，请重新刷新。" };
    }
    return res;
  });

  handle(
    IPC_CHANNELS.UPDATE_OAUTH_MODELS,
    () => { throw new Error("账号模型仅可通过已授权目录刷新。"); },
  );

  handle(
    IPC_CHANNELS.EXPORT_EXTERNAL_PACK,
    async (input: Parameters<AivoraDesktopApi["exportExternalShotPack"]>[0]) => {
      const native = "confirmedVideoPlan" in input;
      if (native && (!input.confirmedVideoPlan || input.targetDir !== undefined || !deps.nativeVideoPacks)) {
        return { ok: false, message: "请从单镜确认页重新选择导出目录" };
      }
      if ("flowNotes" in input) {
        if (!deps.nativeVideoPacks || native || input.targetDir!==undefined || input.tailRepair || !input.flowNotes)
          return {ok:false,message:"核对记录不能同时导出。"};
        try {return deps.nativeVideoPacks.reviewTasks(input.projectId,input.episodeId,input.flowNotes);}
        catch {return {ok:false,message:"无法读取或更新，请检查标识、任务和输出编号，重新读取最新版本。"};}
      }
      let tail;
      if (input.tailRepair !== undefined) {
        const parsed=TailSelectionSchema.safeParse(input.tailRepair);
        const win=deps.getWindow();
        if (!native || !input.confirmedVideoPlan?.flowExportOnly || !parsed.success || !win)
          return {ok:false,message:"请从本地 Flow 入口选择补拍。"};
        const request=parsed.data;
        tail=request;
        if (!request.reviewId) {
          const pick=await dialog.showOpenDialog(win,{
            title:"选择末两拍的同机位目标尾帧",properties:["openFile"],filters:[{name:"目标尾帧",extensions:["png"]}],
          });
          if (pick.canceled || !pick.filePaths[0]) return {ok:false,message:"已取消局部预览。"};
          try {
            return await deps.nativeVideoPacks!.previewTail(input.projectId,input.episodeId,input.confirmedVideoPlan,{
              side:request.side,flowSec:request.flowSec,takeId:request.takeId,sourceSha:request.sourceSha,
              edit:request.edit,calibrationSha:request.calibrationSha,lastPath:pick.filePaths[0],
            });
          } catch(e) {
            return {ok:false,message:e instanceof Error && /^[\u4e00-\u9fff]/.test(e.message) ?
              e.message : "无法预览末段，请核对本地素材。"};
          }
        }
      }
      let targetDir = input.targetDir;
      if (!targetDir) {
        const win = deps.getWindow();
        if (!win) return { ok: false, message: "窗口不可用" };
        const chosen = await dialog.showOpenDialog(win, {
          title: "选择网页外采包导出目录",
          properties: ["openDirectory", "createDirectory"],
        });
        if (chosen.canceled || !chosen.filePaths[0]) {
          return { ok: false, message: "已取消导出外采包" };
        }
        targetDir = chosen.filePaths[0];
      }
      if (native) {
        const result = await deps.nativeVideoPacks!.save(input.projectId, input.episodeId, input.confirmedVideoPlan!, targetDir, tail);
        if (result.ok && result.outputDir) deps.allowedRevealPaths.add(path.resolve(result.outputDir));
        return result;
      }
      const ws = deps.projects.openProject(input.projectId);
      const dir = deps.projects.resolveProjectDir(input.projectId);
      if (!dir) return { ok: false, message: "作品目录不存在" };
      const res = exportExternalShotPack({
        workspace: ws,
        projectDir: dir,
        episodeId: input.episodeId,
        targetDir,
      });
      if (res.ok && res.outputDir) {
        deps.allowedRevealPaths.add(path.resolve(res.outputDir));
        lastExportedDropDirByEpisode.set(
          `${input.projectId}:${input.episodeId}`,
          path.join(res.outputDir, "回流放入这里"),
        );
      }
      return res;
    },
  );

  handle(
    IPC_CHANNELS.SCAN_EXTERNAL_DROP,
    async (input: { projectId: string; episodeId: string; folderDir?: string }) => {
      let folderDir = input.folderDir;
      if (!folderDir) {
        const win = deps.getWindow();
        if (!win) {
          return {
            ok: false,
            items: [],
            matchedCount: 0,
            unmatchedCount: 0,
            duplicateCount: 0,
            ignoredTempCount: 0,
            message: "窗口不可用",
          };
        }
        const rememberedDropDir = lastExportedDropDirByEpisode.get(
          `${input.projectId}:${input.episodeId}`,
        );
        const chosen = await dialog.showOpenDialog(win, {
          title: "选择网页版下载/回流文件夹",
          ...(rememberedDropDir ? { defaultPath: rememberedDropDir } : {}),
          properties: ["openDirectory"],
        });
        if (chosen.canceled || !chosen.filePaths[0]) {
          return {
            ok: false,
            items: [],
            matchedCount: 0,
            unmatchedCount: 0,
            duplicateCount: 0,
            ignoredTempCount: 0,
            message: "已取消选择回流目录",
          };
        }
        folderDir = chosen.filePaths[0];
      }
      const ws = deps.projects.openProject(input.projectId);
      return scanExternalDropFolder({ workspace: ws, episodeId: input.episodeId, folderDir });
    },
  );

  handle(IPC_CHANNELS.COMMIT_EXTERNAL_DROP, (input: ExternalDropCommitInput) =>
    commitExternalDropImport(deps.projects, input),
  );

  handle(
    IPC_CHANNELS.GENERATE_PROJECT_BGM,
    async (input: Parameters<AivoraDesktopApi["generateProjectBgm"]>[0]) =>
      generateProjectBgmWithBudget(
        { projects: deps.projects, globalConfig: deps.globalConfig, fetcher: deps.fetcher },
        input,
      ),
  );

  handle(
    IPC_CHANNELS.APPLY_PROJECT_BGM_CANDIDATE,
    (input: { projectId: string; assetId: string }) => {
      try {
        const workspace = deps.projects.applyProjectBgmCandidate(input.projectId, input.assetId);
        return {
          ok: true,
          projectId: input.projectId,
          workspace,
          message: "已将试听候选设为当前作品的背景配乐",
        };
      } catch (err) {
        return {
          ok: false,
          projectId: input.projectId,
          message: err instanceof Error ? err.message : "采用候选配乐失败",
        };
      }
    },
  );

  handle(
    IPC_CHANNELS.DELETE_PROJECT_BGM_CANDIDATE,
    (input: { projectId: string; assetId: string }) => {
      try {
        const workspace = deps.projects.deleteProjectBgmCandidate(input.projectId, input.assetId);
        return {
          ok: true,
          projectId: input.projectId,
          workspace,
          message: "已移除该候选配乐",
        };
      } catch (err) {
        return {
          ok: false,
          projectId: input.projectId,
          message: err instanceof Error ? err.message : "删除候选配乐失败",
        };
      }
    },
  );

  handle(IPC_CHANNELS.LIST_BUILTIN_BGM, () => listBuiltinBgmTracks());

  handle(
    IPC_CHANNELS.APPLY_BUILTIN_BGM,
    (input: { projectId: string; trackId: string; episodeId?: string; cueId?: string }) => {
      try {
        return applyBuiltinTrackToTarget(deps.projects, input);
      } catch (err) {
        return {
          ok: false,
          projectId: input.projectId,
          message: err instanceof Error ? err.message : "采用内置配乐失败",
        };
      }
    },
  );

  handle(
    IPC_CHANNELS.UPDATE_EPISODE_BGM_CUES,
    (input: {
      projectId: string;
      episodeId: string;
      bgmCues: import("../../shared/types/domain").EpisodeBgmCue[];
    }) => {
      try {
        const workspace = saveEpisodeBgmCues(deps.projects, input);
        return { ok: true, workspace, message: "已保存本集分段配乐设置" };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : "保存分段配乐失败",
        };
      }
    },
  );

  handle(
    IPC_CHANNELS.AUTO_PLAN_EPISODE_BGM,
    (input: { projectId: string; episodeId: string }) => {
      try {
        return autoPlanEpisodeBgmCues(deps.projects, input);
      } catch (err) {
        return {
          ok: false,
          cues: [],
          message: err instanceof Error ? err.message : "自动按场次配乐失败",
        };
      }
    },
  );
}
