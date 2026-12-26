import type { V33SafetyDesktopApi } from "../../shared/types/v33-safety-ipc";

/** Browser / happy-dom preview stubs for v3.3 Safety area methods. */
export function createV33SafetyPreviewApi(): V33SafetyDesktopApi {
  return {
    readCreativeDecisions: async () => { throw new Error("创作确认仅在桌面作品中可用。"); },
    saveCreativeDecision: async () => { throw new Error("创作确认仅在桌面作品中可用。"); },
    readOutboundPolicy: async () => { throw new Error("外发权限只能在桌面作品中读取"); },
    saveOutboundPolicy: async () => { throw new Error("外发权限只能在桌面作品中保存"); },
    v33PreviewCleanup: async () => ({
      ok: true,
      candidates: [],
      message: "预览模式：当前没有可清理的本地文件。",
    }),
    v33ExecuteCleanup: async () => ({
      ok: false,
      removedFiles: 0,
      freedBytes: 0,
      skipped: 0,
      rolledBack: 0,
      manualReview: 0,
      message: "安全清理仅在桌面端可用。",
    }),
    v33ListQuarantineJournal: async () => ({
      ok: true,
      items: [],
    }),
    v33RestoreQuarantineEntries: async () => ({
      ok: false,
      restored: 0,
      renamed: 0,
      skipped: 0,
      results: [],
      message: "隔离恢复仅在桌面端可用。",
    }),
    v33PreviewPurgeQuarantine: async () => ({
      ok: true,
      retentionDays: 7,
      confirmationToken: "",
      eligible: [],
      blocked: [],
      totalBytes: 0,
      message: "预览模式：无已过保留期的隔离项。",
    }),
    v33PurgeQuarantineEntries: async () => ({
      ok: false,
      purged: 0,
      skipped: 0,
      freedBytes: 0,
      message: "永久删除仅在桌面端可用。",
    }),
    v33ListSharedImports: async () => ({
      ok: true,
      items: [],
    }),
    v33ImportSharedAssetSafe: async () => ({
      ok: false,
      message: "共享资产安全导入仅在桌面端可用。",
    }),
    v33UndoSharedImport: async () => ({
      ok: false,
      message: "共享资产导入撤销仅在桌面端可用。",
    }),
  };
}
