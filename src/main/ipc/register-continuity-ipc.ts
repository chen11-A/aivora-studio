import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { GenerationJobQueue } from "../jobs/job-queue";
import { importShotAuxiliaryMedia } from "../media/frame-extractor";
import { renderShotSeamPreview } from "../media/seam-preview";
import { extractPreviousShotTailFrame } from "../media/tail-frame-handoff";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { createAuthorizedIpcRegistrar, resolveOrPickOpenFile } from "./ipc-helpers";
import { registerSeamContinuationIpc } from "./register-seam-continuation-ipc";
import { registerSpatialStageIpc } from "./register-spatial-stage-ipc";
import { registerV22WorkbenchIpc } from "./register-v22-ipc";
import { registerV23FeaturesIpc } from "./register-v23-ipc";
import { registerV24CinematicsIpc } from "./register-v24-ipc";

export type ContinuityIpcDeps = {
  projects: ProjectStore;
  globalConfig?: GlobalConfigStore;
  jobQueue?: GenerationJobQueue;
  fetcher?: typeof fetch;
  allowedRevealPaths?: Set<string>;
  getWindow: () => BrowserWindow | null;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
};

export function registerContinuityIpcHandlers(deps: ContinuityIpcDeps): void {
  registerV22WorkbenchIpc(deps);
  registerV23FeaturesIpc(deps);
  registerV24CinematicsIpc(deps);
  registerSpatialStageIpc(deps);
  if (deps.globalConfig && deps.jobQueue && deps.allowedRevealPaths) {
    registerSeamContinuationIpc({
      projects: deps.projects,
      globalConfig: deps.globalConfig,
      jobQueue: deps.jobQueue,
      allowedRevealPaths: deps.allowedRevealPaths,
      getWindow: deps.getWindow,
      assertAuthorized: deps.assertAuthorized,
    });
  }
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);

  /**
   * Extracts the exact final frame from the previous shot's adopted video take & trim window
   * ONLY when in the same location zone, saves it as a confirmed image take on the current shot,
   * and records `upstreamSeam` provenance without overwriting any downstream takes on future switches.
   */
  handle(
    IPC_CHANNELS.SHOT_EXTRACT_PREV_TAIL_FRAME,
    async (input: { projectId: string; shotId: string }) =>
      extractPreviousShotTailFrame({
        projects: deps.projects,
        projectId: input.projectId,
        shotId: input.shotId,
      }),
  );

  handle(
    IPC_CHANNELS.SHOT_IMPORT_END_FRAME,
    async (input: { projectId: string; shotId: string; sourceFilePath?: string }) => {
      try {
        const picked = await resolveOrPickOpenFile({
          sourceFilePath: input.sourceFilePath,
          getWindow: deps.getWindow,
          title: "选择本镜目标尾帧图（首尾帧桥接）",
          filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }],
          cancelMessage: "已取消选择尾帧图",
        });
        if (!picked.ok) return { ok: false, message: picked.message };
        const ws = deps.projects.openProject(input.projectId);
        const imported = await importShotAuxiliaryMedia({
          projectDir: ws.dirPath,
          sourceFilePath: picked.filePath,
          kind: "image",
        });
        deps.projects.updateShot({
          projectId: input.projectId,
          shotId: input.shotId,
          endFrameMediaPath: imported.mediaPath,
          videoGenMode: "first_last",
        });
        return {
          ok: true,
          mediaPath: imported.mediaPath,
          workspace: deps.projects.openProject(input.projectId),
          message: "已导入本镜目标尾帧，并自动切换为「首尾帧桥接」模式",
        };
      } catch (err) {
        return {
          ok: false,
          message: `导入尾帧失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(
    IPC_CHANNELS.SHOT_IMPORT_REF_VIDEO,
    async (input: { projectId: string; shotId: string; sourceFilePath?: string }) => {
      try {
        const picked = await resolveOrPickOpenFile({
          sourceFilePath: input.sourceFilePath,
          getWindow: deps.getWindow,
          title: "选择真人表演动作 / 运镜参考视频（自动切多参考模式）",
          filters: [{ name: "视频", extensions: ["mp4", "mov", "webm", "m4v", "mkv"] }],
          cancelMessage: "已取消选择参考视频",
        });
        if (!picked.ok) return { ok: false, message: picked.message };
        const ws = deps.projects.openProject(input.projectId);
        const imported = await importShotAuxiliaryMedia({
          projectDir: ws.dirPath,
          sourceFilePath: picked.filePath,
          kind: "video",
        });
        deps.projects.updateShot({
          projectId: input.projectId,
          shotId: input.shotId,
          referenceVideoPath: imported.mediaPath,
          videoGenMode: "multimodal_ref",
        });
        return {
          ok: true,
          mediaPath: imported.mediaPath,
          workspace: deps.projects.openProject(input.projectId),
          message: `已导入真人动作/运镜参考视频${imported.durationSec ? `（${imported.durationSec}s）` : ""}，并自动切换为「多参考图+视频」模式`,
        };
      } catch (err) {
        return {
          ok: false,
          message: `导入参考视频失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(
    IPC_CHANNELS.SHOT_PREVIEW_SEAM,
    async (input: { projectId: string; episodeId: string; shotId: string }) => {
      try {
        const ws = deps.projects.openProject(input.projectId);
        return await renderShotSeamPreview({
          workspace: ws,
          projectDir: ws.dirPath,
          episodeId: input.episodeId,
          shotId: input.shotId,
        });
      } catch (err) {
        return {
          ok: false,
          message: `渲染接缝试片失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );
}
