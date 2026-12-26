import type { ProjectWorkspace } from "../../shared/types/domain";
import type { AivoraV23DesktopApi, SharedLibraryAsset } from "../../shared/types/v23-features";

export function createV23PreviewFallback(
  workspaces: Map<string, ProjectWorkspace>,
): AivoraV23DesktopApi {
  const sharedItems: SharedLibraryAsset[] = [];
  return {
    updateEpisodeSoundscape: async (input) => {
      const ws = workspaces.get(input.projectId);
      if (!ws) return { ok: false, message: "作品不存在" };
      ws.episodes = ws.episodes.map((ep) =>
        ep.id === input.episodeId
          ? { ...ep, ambiencePreset: input.ambiencePreset, ambienceVolumeDb: input.ambienceVolumeDb }
          : ep,
      );
      return { ok: true, workspace: structuredClone(ws), message: "已更新环境声景设置" };
    },
    listSharedLibraryAssets: async () => ({ ok: true, items: [...sharedItems] }),
    saveAssetToSharedLibrary: async (input) => {
      const ws = workspaces.get(input.projectId);
      const asset = ws?.assets.find((a) => a.id === input.assetId);
      if (!ws || !asset || (asset.kind !== "character" && asset.kind !== "scene" && asset.kind !== "prop")) {
        return { ok: false, message: "仅角色/场景/道具可沉淀到共享库" };
      }
      const item: SharedLibraryAsset = {
        id: `shlib_${Date.now().toString(36)}`,
        kind: asset.kind,
        name: asset.name,
        description: asset.description,
        voiceId: asset.voiceId,
        mediaRelPath: asset.mediaPath,
        mediaSha256: asset.mediaSha256,
        previewDataUrl: asset.mediaPath,
        sourceProjectName: ws.project.name,
        tags: input.tags ?? [],
        savedAt: new Date().toISOString(),
      };
      sharedItems.unshift(item);
      return { ok: true, item, message: `已将「${asset.name}」沉淀到工作区共享资产库` };
    },
    previewSharedAssetImport: async () => ({ ok: false, message: "请在桌面端核对并导入共享资产。" }),
    importSharedAssetToProject: async () => ({ ok: false, message: "浏览器预览模式暂不支持跨作品导入" }),
    deleteSharedLibraryAsset: async (id) => {
      const idx = sharedItems.findIndex((i) => i.id === id);
      if (idx >= 0) sharedItems.splice(idx, 1);
      return { ok: true, message: "已从共享库移除" };
    },
    getMcpServerStatus: async () => mcpIdle("浏览器预览模式不启动本地 MCP 服务"),
    startMcpServer: async () => mcpIdle("请在桌面客户端中使用受控本地 MCP 服务"),
    stopMcpServer: async () => mcpIdle("MCP 服务未运行"),
    applyMcpChange: mcpUnavailable,
    rejectMcpChange: mcpUnavailable,
    undoMcpChange: mcpUnavailable,
    getMcpSharedThumbnail: mcpUnavailable,
    onWorkspaceExternalChanged: () => () => undefined,
  };
}

async function mcpUnavailable(): Promise<never> {
  throw new Error("请在桌面客户端处理 MCP 提案");
}

function mcpIdle(message: string) {
  return {
    projectId: null,
    allowSharedLibrary: false,
    changes: [],
    running: false,
    host: "127.0.0.1" as const,
    port: null,
    endpointUrl: null,
    token: null,
    allowedTools: [],
    auditLog: [],
    message,
  };
}
