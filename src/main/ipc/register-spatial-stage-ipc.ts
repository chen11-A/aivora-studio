import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type {
  BakeShotSpatialStageInput,
  GenerateSceneSpatialWorldInput,
  ImportSceneSpatialWorldInput,
} from "../../shared/types/spatial-stage-ipc";
import { generateSceneSpatialWorld } from "../media/spatial-world-generator";
import type { GlobalConfigStore } from "../storage/global-store";
import {
  bakeShotSpatialStageToAssets,
  importSceneSpatialWorldAsset,
} from "../media/spatial-stage-baker";
import type { ProjectStore } from "../storage/project-store";
import { createAuthorizedIpcRegistrar, resolveOrPickOpenFile } from "./ipc-helpers";

export type SpatialStageIpcDeps = {
  projects: ProjectStore;
  globalConfig?: GlobalConfigStore;
  fetcher?: typeof fetch;
  getWindow: () => BrowserWindow | null;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
};

export function registerSpatialStageIpc(deps: SpatialStageIpcDeps): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);

  handle(
    IPC_CHANNELS.SPATIAL_STAGE_BAKE_SHOT,
    async (payload: BakeShotSpatialStageInput) =>
      bakeShotSpatialStageToAssets({
        projects: deps.projects,
        payload,
      }),
  );

  handle(
    IPC_CHANNELS.SPATIAL_STAGE_GENERATE_WORLD,
    async (input: GenerateSceneSpatialWorldInput) => {
      if (!deps.globalConfig) return { ok: false, message: "模型中心尚未初始化，无法调用云端 3D 生成" };
      if (input?.mode !== "depth" && input?.mode !== "mesh") return { ok: false, message: "未知的 3D 生成模式" };
      return generateSceneSpatialWorld({
        projects: deps.projects,
        globalConfig: deps.globalConfig,
        fetcher: deps.fetcher,
        input,
      });
    },
  );

  handle(
    IPC_CHANNELS.SPATIAL_STAGE_IMPORT_WORLD,
    async (input: ImportSceneSpatialWorldInput) => {
      try {
        const picked = await resolveOrPickOpenFile({
          sourceFilePath: input.sourceFilePath,
          getWindow: deps.getWindow,
          title: "选择 3D 场景空间文件（.glb / 内嵌 .gltf / .ply / .splat 或深度图 .png）",
          filters: [
            {
              name: "3D 场景与深度图",
              extensions: ["glb", "gltf", "ply", "splat", "png", "jpg", "jpeg", "webp"],
            },
          ],
          cancelMessage: "已取消选择 3D 场景空间文件",
        });
        if (!picked.ok) {
          return { ok: false, message: picked.message };
        }
        return importSceneSpatialWorldAsset({
          projects: deps.projects,
          projectId: input.projectId,
          assetId: input.assetId,
          sourceFilePath: picked.filePath,
        });
      } catch (err) {
        return {
          ok: false,
          message: `导入 3D 场景空间失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );
}
