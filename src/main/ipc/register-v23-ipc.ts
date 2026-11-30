import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { AmbiencePresetSchema } from "../../shared/types/domain";
import { V23_IPC_CHANNELS } from "../../shared/types/v23-features";
import { LocalMcpServer } from "../mcp/local-mcp-server";
import type { ProjectStore } from "../storage/project-store";
import { SharedAssetLibrary } from "../storage/shared-asset-library";

export function registerV23FeaturesIpc(deps: {
  projects: ProjectStore;
  getWindow: () => BrowserWindow | null;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
}): void {
  const sharedLib = new SharedAssetLibrary(deps.projects);
  const mcpServer = new LocalMcpServer(deps.projects, (projectId) => {
    const win = deps.getWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send(V23_IPC_CHANNELS.WORKSPACE_EXTERNAL_CHANGED, projectId);
    }
  });

  app.on("before-quit", () => {
    void mcpServer.stop();
  });

  const handle = <Args extends unknown[], Result>(
    channel: string,
    fn: (...args: Args) => Promise<Result> | Result,
  ) => {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      deps.assertAuthorized(event);
      return fn(...(args as Args));
    });
  };

  handle(
    V23_IPC_CHANNELS.EPISODE_UPDATE_SOUNDSCAPE,
    (input: {
      projectId: string;
      episodeId: string;
      ambiencePreset: string;
      ambienceVolumeDb: number;
    }) => {
      try {
        const preset = AmbiencePresetSchema.parse(input.ambiencePreset);
        const vol = Number(
          Math.max(-42, Math.min(-6, Number.isFinite(input.ambienceVolumeDb) ? input.ambienceVolumeDb : -26)).toFixed(1),
        );
        const now = new Date().toISOString();
        deps.projects.withProjectDb(input.projectId, (db) => {
          const ep = db.get<{ id: string }>(`SELECT id FROM episodes WHERE id = ?`, input.episodeId);
          if (!ep) throw new Error("分集不存在");
          db.transaction(() => {
            db.run(
              `UPDATE episodes SET ambience_preset = ?, ambience_volume_db = ?, updated_at = ? WHERE id = ?`,
              preset,
              vol,
              now,
              input.episodeId,
            );
            db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, input.projectId);
          });
        });
        return {
          ok: true,
          workspace: deps.projects.openProject(input.projectId),
          message: preset === "none" ? "已关闭环境底噪" : `已设置环境底噪（${vol} dB）`,
        };
      } catch (err) {
        return {
          ok: false,
          message: `保存环境底噪失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(V23_IPC_CHANNELS.SHARED_LIB_LIST, () => {
    try {
      return { ok: true, items: sharedLib.list() };
    } catch (err) {
      return {
        ok: false,
        items: [],
        message: err instanceof Error ? err.message : String(err),
      };
    }
  });

  handle(
    V23_IPC_CHANNELS.SHARED_LIB_SAVE_ASSET,
    (input: { projectId: string; assetId: string; tags?: string[] }) => {
      try {
        const res = sharedLib.saveFromProject(input);
        return { ok: true, item: res.item, message: res.message };
      } catch (err) {
        return {
          ok: false,
          message: `沉淀共享资产失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(
    V23_IPC_CHANNELS.SHARED_LIB_IMPORT_TO_PROJECT,
    (input: { projectId: string; sharedAssetId: string }) => {
      try {
        const res = sharedLib.importIntoProject(input);
        return { ok: true, workspace: res.workspace, message: res.message };
      } catch (err) {
        return {
          ok: false,
          message: `引用共享资产失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(V23_IPC_CHANNELS.SHARED_LIB_DELETE, (sharedAssetId: string) => {
    try {
      return sharedLib.delete(sharedAssetId);
    } catch (err) {
      return {
        ok: false,
        message: `移除共享资产失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  });

  handle(V23_IPC_CHANNELS.MCP_STATUS, () => mcpServer.getStatus());

  handle(V23_IPC_CHANNELS.MCP_START, async (preferredPort?: number) => {
    try {
      return await mcpServer.start(preferredPort ?? 0);
    } catch (err) {
      return mcpServer.getStatus(
        `启动 MCP 服务失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });

  handle(V23_IPC_CHANNELS.MCP_STOP, async () => mcpServer.stop());
}
