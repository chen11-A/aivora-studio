import { app, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { randomUUID } from "node:crypto";
import { AmbiencePresetSchema } from "../../shared/types/domain";
import { V23_IPC_CHANNELS } from "../../shared/types/v23-features";
import { LocalMcpServer } from "../mcp/local-mcp-server";
import type { ProjectStore } from "../storage/project-store";
import { SharedAssetLibrary } from "../storage/shared-asset-library";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";
import { applyMcpSharedImport, getMcpSharedThumbnail, proposeMcpSharedImport, undoMcpSharedImport } from "../mcp/mcp-shared-review";

export function registerV23FeaturesIpc(deps: {
  projects: ProjectStore;
  getWindow: () => BrowserWindow | null;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
}): void {
  const sharedLib = new SharedAssetLibrary(deps.projects);
  const desktopSharedSession = `desktop-shared:${randomUUID()}`;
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

  handle(
    V23_IPC_CHANNELS.SHARED_LIB_PREVIEW_IMPORT,
    (input: { projectId: string; sharedAssetId: string; targetName?: string }) => {
      try {
        const proposed = proposeMcpSharedImport(deps.projects, input.projectId, desktopSharedSession, input.sharedAssetId, input.targetName);
        return { ok: true, approvalId: proposed.id, preview: proposed.preview, thumbnail: getMcpSharedThumbnail(deps.projects, input.projectId, desktopSharedSession, proposed.id), message: "请核对目标、内容和素材后确认。" };
      } catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) }; }
    },
  );

  handle(
    V23_IPC_CHANNELS.SHARED_LIB_IMPORT_TO_PROJECT,
    (input: { projectId: string; sharedAssetId: string; approvalId?: string }) => {
      try {
        if (!input.approvalId) throw new Error("请先查看导入预览并明确确认。");
        const matches = deps.projects.withProjectDb(input.projectId, (db) => Boolean(db.get("SELECT id FROM mcp_change_reviews WHERE id = ? AND origin_project_id = ? AND session_id = ? AND object_id = ? AND kind = 'shared_asset' AND status = 'pending'", input.approvalId!, input.projectId, desktopSharedSession, input.sharedAssetId)));
        if (!matches) throw new Error("预览不存在、作品或来源已变化，请重新核对。");
        applyMcpSharedImport(deps.projects, input.projectId, desktopSharedSession, input.approvalId);
        return { ok: true, workspace: deps.projects.openProject(input.projectId), changeId: input.approvalId, message: "已新建设定资产；未导入图片或声音绑定。" };
      } catch (err) {
        return {
          ok: false,
          message: `引用共享资产失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(V23_IPC_CHANNELS.SHARED_LIB_UNDO_IMPORT, (input: { projectId: string; changeId: string }) => {
    try {
      const matches = deps.projects.withProjectDb(input.projectId, (db) => Boolean(db.get("SELECT id FROM mcp_change_reviews WHERE id = ? AND origin_project_id = ? AND session_id = ? AND kind = 'shared_asset' AND status = 'applied'", input.changeId, input.projectId, desktopSharedSession)));
      if (!matches) throw new Error("没有可撤销的本次引用。");
      undoMcpSharedImport(deps.projects, input.projectId, input.changeId);
      return { ok: true, workspace: deps.projects.openProject(input.projectId), message: "已撤销新建记录；没有删除磁盘文件。" };
    } catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) }; }
  });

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

  handle(V23_IPC_CHANNELS.MCP_START, async (input: { projectId: string; preferredPort?: number; allowSharedLibrary?: boolean }) => {
    try {
      return await mcpServer.start(input?.preferredPort ?? 0, input?.projectId, input?.allowSharedLibrary === true);
    } catch (err) {
      return mcpServer.getStatus(
        `启动 MCP 服务失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  });

  handle(V23_IPC_CHANNELS.MCP_STOP, async () => mcpServer.stop());
  handle(V23_IPC_CHANNELS.MCP_APPLY_CHANGE, (input: { projectId: string; changeId: string }) => mcpServer.applyChange(input.projectId, input.changeId));
  handle(V23_IPC_CHANNELS.MCP_REJECT_CHANGE, (input: { projectId: string; changeId: string }) => mcpServer.rejectChange(input.projectId, input.changeId));
  handle(V23_IPC_CHANNELS.MCP_UNDO_CHANGE, (input: { projectId: string; changeId: string }) => mcpServer.undoChange(input.projectId, input.changeId));
  handle(V23_IPC_CHANNELS.MCP_SHARED_THUMBNAIL, (input: { projectId: string; changeId: string }) => mcpServer.sharedThumbnail(input.projectId, input.changeId));
}
