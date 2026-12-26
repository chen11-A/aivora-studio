import { approveSharedImport, importReviewedAsset } from "./shared-import-review";
import { app, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { AmbiencePresetSchema } from "../../shared/types/domain";
import { V23_IPC_CHANNELS, type McpStartInput, type McpChangeInput } from "../../shared/types/v23-features";
import { LocalMcpServer } from "../mcp/local-mcp-server";
import type { ProjectStore } from "../storage/project-store";
import { SharedAssetLibrary } from "../storage/shared-asset-library";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";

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

  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);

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

  handle(V23_IPC_CHANNELS.SHARED_LIB_PREVIEW_IMPORT, (input: Parameters<typeof approveSharedImport>[2]) =>
    approveSharedImport(deps.projects, sharedLib, input));
  handle(
    V23_IPC_CHANNELS.SHARED_LIB_IMPORT_TO_PROJECT,
    (input: Parameters<typeof importReviewedAsset>[2]) => {
      try {
        const res = importReviewedAsset(deps.projects, sharedLib, input);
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

  handle(V23_IPC_CHANNELS.MCP_START, async (input: McpStartInput) => {
    try {
      return await mcpServer.start(input?.preferredPort ?? 0, input?.projectId, input?.allowSharedLibrary === true);
    } catch (err) {
      // A failed rebind must not return the active project's token as a successful start.
      if (mcpServer.getStatus().running) throw err;
      return mcpServer.getStatus(
        `启动 MCP 服务失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });

  handle(V23_IPC_CHANNELS.MCP_STOP, async () => mcpServer.stop());
  handle(V23_IPC_CHANNELS.MCP_APPLY_CHANGE, (input: McpChangeInput) =>
    mcpServer.applyChange(input.projectId, input.changeId));
  handle(V23_IPC_CHANNELS.MCP_REJECT_CHANGE, (input: McpChangeInput) =>
    mcpServer.rejectChange(input.projectId, input.changeId));
  handle(V23_IPC_CHANNELS.MCP_UNDO_CHANGE, (input: McpChangeInput) =>
    mcpServer.undoChange(input.projectId, input.changeId));
  handle(V23_IPC_CHANNELS.MCP_SHARED_THUMBNAIL, (input: McpChangeInput) =>
    mcpServer.sharedThumbnail(input.projectId, input.changeId));
}
