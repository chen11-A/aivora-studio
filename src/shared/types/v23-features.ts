import type { AmbiencePreset, AssetKind, ProjectWorkspace } from "./domain";

export const V23_IPC_CHANNELS = {
  EPISODE_UPDATE_SOUNDSCAPE: "aivora:episode:updateSoundscape",
  SHARED_LIB_LIST: "aivora:sharedLib:list",
  SHARED_LIB_SAVE_ASSET: "aivora:sharedLib:saveAsset",
  SHARED_LIB_IMPORT_TO_PROJECT: "aivora:sharedLib:importToProject",
  SHARED_LIB_PREVIEW_IMPORT: "aivora:sharedLib:preview-import",
  SHARED_LIB_UNDO_IMPORT: "aivora:sharedLib:undo-import",
  SHARED_LIB_DELETE: "aivora:sharedLib:delete",
  MCP_STATUS: "aivora:mcp:status",
  MCP_START: "aivora:mcp:start",
  MCP_STOP: "aivora:mcp:stop",
  MCP_APPLY_CHANGE: "aivora:mcp:apply-change",
  MCP_REJECT_CHANGE: "aivora:mcp:reject-change",
  MCP_UNDO_CHANGE: "aivora:mcp:undo-change",
  MCP_SHARED_THUMBNAIL: "aivora:mcp:shared-thumbnail",
  WORKSPACE_EXTERNAL_CHANGED: "aivora:workspace:externalChanged",
} as const;

export type SharedLibraryAsset = {
  id: string;
  kind: Exclude<AssetKind, "voice" | "music">;
  name: string;
  description: string;
  lightingNotes?: string;
  voiceId: string | null;
  mediaRelPath: string | null;
  mediaSha256: string | null;
  previewDataUrl?: string | null;
  safetyMessage?: string;
  sourceProjectName: string;
  tags: string[];
  savedAt: string;
};

export type McpAuditEntry = {
  id: string;
  timestamp: string;
  method: string;
  toolName?: string;
  ok: boolean;
  summary: string;
};

export type McpServerStatus = {
  running: boolean;
  host: "127.0.0.1";
  port: number | null;
  endpointUrl: string | null;
  token: string | null;
  allowedTools: string[];
  auditLog: McpAuditEntry[];
  projectId: string | null;
  allowSharedLibrary: boolean;
  changes: Array<{ id: string; kind: string; objectId: string; status: string; preview: unknown; createdAt: string }>;
  message: string;
};

export interface AivoraV23DesktopApi {
  updateEpisodeSoundscape: (input: {
    projectId: string;
    episodeId: string;
    ambiencePreset: AmbiencePreset;
    ambienceVolumeDb: number;
  }) => Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>;

  listSharedLibraryAssets: () => Promise<{ ok: boolean; items: SharedLibraryAsset[]; message?: string }>;

  saveAssetToSharedLibrary: (input: {
    projectId: string;
    assetId: string;
    tags?: string[];
  }) => Promise<{ ok: boolean; item?: SharedLibraryAsset; message: string }>;

  importSharedAssetToProject: (input: {
    projectId: string;
    sharedAssetId: string;
    approvalId?: string;
  }) => Promise<{ ok: boolean; workspace?: ProjectWorkspace; changeId?: string; message: string }>;

  previewSharedAssetImport: (input: { projectId: string; sharedAssetId: string; targetName?: string }) => Promise<{ ok: boolean; approvalId?: string; preview?: { name: string; kind: string; description: string; imageSha256: string | null; hasImage: boolean; canApply: boolean; blockedReason: string | null; notice: string }; thumbnail?: string | null; message: string }>;
  undoSharedAssetImport: (input: { projectId: string; changeId: string }) => Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>;

  deleteSharedLibraryAsset: (sharedAssetId: string) => Promise<{ ok: boolean; message: string }>;

  getMcpServerStatus: () => Promise<McpServerStatus>;
  startMcpServer: (input: { projectId: string; preferredPort?: number; allowSharedLibrary?: boolean }) => Promise<McpServerStatus>;
  stopMcpServer: () => Promise<McpServerStatus>;
  applyMcpChange: (input: { projectId: string; changeId: string }) => Promise<void>;
  rejectMcpChange: (input: { projectId: string; changeId: string }) => Promise<void>;
  undoMcpChange: (input: { projectId: string; changeId: string }) => Promise<void>;
  getMcpSharedThumbnail: (input: { projectId: string; changeId: string }) => Promise<string | null>;
  onWorkspaceExternalChanged: (handler: (projectId: string) => void) => () => void;
}
