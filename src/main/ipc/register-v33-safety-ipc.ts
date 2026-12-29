import { readCreativeDecisions, saveCreativeDecision } from "../storage/creative-decisions";
import type { CreativeChange, CreativeScope } from "../../shared/types/creative-decision";
import { getOutboundPolicy, saveOutboundPolicy } from "../storage/outbound-rights";
import type { OutboundChange } from "../../shared/types/outbound-rights";
import { importReviewedAsset } from "./shared-import-review";
import {
  V33_SAFETY_IPC_CHANNELS,
  type V33CleanupCandidate,
} from "../../shared/types/v33-safety-ipc";
import { activeGenerationCountForProject } from "../jobs/in-flight-generation";
import {
  listQuarantineJournal,
  previewPurgeQuarantinedAssets,
  purgeExpiredQuarantinedAssets,
  restoreQuarantineJournalEntries,
} from "../storage/asset-quarantine-journal";
import { cleanUnreferencedAssetsInProject } from "../storage/project-maintenance";
import { SharedAssetLibrary } from "../storage/shared-asset-library";
import { canRunAssetCleanup } from "./activity-tracker";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";
import type { V33IpcDeps } from "./v33-ipc-deps";

function hasActiveProjectJobs(deps: V33IpcDeps, projectId: string): boolean {
  if (activeGenerationCountForProject(projectId) > 0) return true;
  return deps.projects.withProjectDb(projectId, (db) =>
    Boolean(db.get("SELECT id FROM jobs WHERE status = 'running' LIMIT 1")),
  );
}

/** Registers v3.3 Safety area ipcMain handlers via createAuthorizedIpcRegistrar(deps.assertAuthorized). */
export function registerV33SafetyIpcHandlers(deps: V33IpcDeps): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);
  const sharedLib = new SharedAssetLibrary(deps.projects);

  handle(V33_SAFETY_IPC_CHANNELS.READ_CREATIVE_DECISIONS, (scope: CreativeScope) =>
    readCreativeDecisions(deps, scope));
  handle(V33_SAFETY_IPC_CHANNELS.SAVE_CREATIVE_DECISION, (change: CreativeChange) =>
    saveCreativeDecision(deps, change));
  handle(V33_SAFETY_IPC_CHANNELS.READ_OUTBOUND_POLICY, (projectId: string) =>
    deps.projects.withProjectDb(projectId, db => getOutboundPolicy(db, projectId)));
  handle(V33_SAFETY_IPC_CHANNELS.SAVE_OUTBOUND_POLICY, (change: OutboundChange) =>
    deps.projects.withProjectDb(change.projectId, db => saveOutboundPolicy(db, change)));

  handle(V33_SAFETY_IPC_CHANNELS.PREVIEW_CLEANUP, (projectId: string) => {
    if (!canRunAssetCleanup(false) || hasActiveProjectJobs(deps, projectId)) {
      return {
        ok: false,
        candidates: [],
        message: "仍有本地处理或生成任务运行，请等待结束后再预览清理。",
      };
    }
    try {
      const res = deps.projects.withProjectDb(projectId, (db, dir) =>
        cleanUnreferencedAssetsInProject(dir, db, { previewOnly: true }),
      );
      const candidates: V33CleanupCandidate[] = res.candidates.map((c) => ({
        path: c.path,
        relPath: c.relPath ?? c.path,
        kind: c.kind,
        size: c.size,
        mtimeMs: c.mtimeMs ?? 0,
        sha256: c.sha256,
        dev: c.dev ?? "",
        ino: c.ino ?? "",
        nlink: c.nlink ?? 1,
        fileIdentity: c.fileIdentity ?? "",
      }));
      return {
        ok: true,
        candidates,
        message: candidates.length
          ? `发现 ${candidates.length} 个未引用候选文件（执行时先移入隔离区再复核身份，不符自动回滚）。`
          : "当前作品目录干净，没有未引用的孤儿素材或缓存文件。",
      };
    } catch (err) {
      return {
        ok: false,
        candidates: [],
        message: err instanceof Error ? err.message : String(err),
      };
    }
  });

  handle(
    V33_SAFETY_IPC_CHANNELS.EXECUTE_CLEANUP,
    (projectId: string, approved: V33CleanupCandidate[]) => {
      if (!canRunAssetCleanup(false) || hasActiveProjectJobs(deps, projectId)) {
        return {
          ok: false,
          removedFiles: 0,
          freedBytes: 0,
          skipped: 0,
          rolledBack: 0,
          manualReview: 0,
          message: "仍有本地处理或生成任务运行，请等待结束后再清理。",
        };
      }
      if (!Array.isArray(approved) || approved.length > 20_000) {
        return {
          ok: false,
          removedFiles: 0,
          freedBytes: 0,
          skipped: 0,
          rolledBack: 0,
          manualReview: 0,
          message: "请先预览并确认清理文件列表。",
        };
      }
      try {
        const res = deps.projects.withProjectDb(projectId, (db, dir) =>
          cleanUnreferencedAssetsInProject(dir, db, { approved }),
        );
        const rolledBack = res.rolledBack ?? 0;
        const manualReview = res.manualReview ?? 0;
        const extra =
          (rolledBack > 0 ? `，复核不符自动回滚 ${rolledBack} 项` : "") +
          (manualReview > 0 ? `，${manualReview} 项需人工处理（已保留在隔离区）` : "");
        return {
          ok: !res.scanIssue,
          removedFiles: res.removedFiles,
          freedBytes: res.freedBytes,
          skipped: res.skipped,
          rolledBack,
          manualReview,
          batchId: res.batchId,
          message: res.scanIssue
            ? `清理已中止。${res.scanIssue}。已隔离 ${res.removedFiles} 项${extra}，请在作品菜单复核。`
            : `已安全处理 ${res.removedFiles} 项，跳过 ${res.skipped} 项${extra}；隔离素材可在作品菜单恢复。`,
        };
      } catch (err) {
        return {
          ok: false,
          removedFiles: 0,
          freedBytes: 0,
          skipped: 0,
          rolledBack: 0,
          manualReview: 0,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  handle(
    V33_SAFETY_IPC_CHANNELS.LIST_QUARANTINE_JOURNAL,
    (projectId: string, options?: { retentionDays?: number; includeHistory?: boolean }) => {
      try {
        const items = deps.projects.withProjectDb(projectId, (db, dir) =>
          listQuarantineJournal(dir, db, options),
        );
        return { ok: true, items };
      } catch (err) {
        return {
          ok: false,
          items: [],
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  handle(
    V33_SAFETY_IPC_CHANNELS.RESTORE_QUARANTINE_ENTRIES,
    (input: {
      projectId: string;
      selected: Array<{ id?: string; batch: string; name: string; sha256: string }>;
      conflictPolicy?: "rename" | "skip";
    }) => {
      if (!canRunAssetCleanup(false) || hasActiveProjectJobs(deps, input.projectId)) {
        return {
          ok: false,
          restored: 0,
          renamed: 0,
          skipped: input.selected?.length ?? 0,
          results: [],
          message: "仍有本地处理或生成任务运行，请等待结束后再恢复隔离素材。",
        };
      }
      try {
        return deps.projects.withProjectDb(input.projectId, (db, dir) =>
          restoreQuarantineJournalEntries(dir, db, input.selected ?? [], {
            conflictPolicy: input.conflictPolicy ?? "rename",
          }),
        );
      } catch (err) {
        return {
          ok: false,
          restored: 0,
          renamed: 0,
          skipped: input.selected?.length ?? 0,
          results: [],
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  handle(
    V33_SAFETY_IPC_CHANNELS.PREVIEW_PURGE_QUARANTINE,
    (input: { projectId: string; retentionDays?: number }) => {
      if (!canRunAssetCleanup(false) || hasActiveProjectJobs(deps, input.projectId)) {
        return {
          ok: false,
          retentionDays: input.retentionDays ?? 7,
          confirmationToken: "",
          eligible: [],
          blocked: [],
          totalBytes: 0,
          message: "仍有本地处理或生成任务运行，请等待结束后再检查永久删除。",
        };
      }
      try {
        return deps.projects.withProjectDb(input.projectId, (db, dir) =>
          previewPurgeQuarantinedAssets(dir, db, { retentionDays: input.retentionDays }),
        );
      } catch (err) {
        return {
          ok: false,
          retentionDays: input.retentionDays ?? 7,
          confirmationToken: "",
          eligible: [],
          blocked: [],
          totalBytes: 0,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  handle(
    V33_SAFETY_IPC_CHANNELS.PURGE_QUARANTINE_ENTRIES,
    (input: {
      projectId: string;
      entryIds: string[];
      confirmationToken: string;
      confirmPermanentDelete: boolean;
      retentionDays?: number;
    }) => {
      if (!canRunAssetCleanup(false) || hasActiveProjectJobs(deps, input.projectId)) {
        return {
          ok: false,
          purged: 0,
          skipped: input.entryIds?.length ?? 0,
          freedBytes: 0,
          message: "仍有本地处理或生成任务运行，请等待结束后再执行永久删除。",
        };
      }
      try {
        return deps.projects.withProjectDb(input.projectId, (db, dir) =>
          purgeExpiredQuarantinedAssets(dir, db, input),
        );
      } catch (err) {
        return {
          ok: false,
          purged: 0,
          skipped: input.entryIds?.length ?? 0,
          freedBytes: 0,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  handle(V33_SAFETY_IPC_CHANNELS.LIST_SHARED_IMPORTS, (projectId: string) => {
    try {
      return { ok: true, items: sharedLib.listImports(projectId) };
    } catch (err) {
      return {
        ok: false,
        items: [],
        message: err instanceof Error ? err.message : String(err),
      };
    }
  });

  handle(
    V33_SAFETY_IPC_CHANNELS.IMPORT_SHARED_ASSET_SAFE,
    (input: {
      projectId: string;
      sharedAssetId: string;
      approvalId: string;
      targetName?: string;
      conflictPolicy?: "rename" | "reject";
    }) => {
      try {
        const res = importReviewedAsset(deps.projects, sharedLib, input);
        return {
          ok: true,
          workspace: res.workspace,
          assetId: res.assetId,
          importId: res.importId,
          destRelPath: res.destRelPath,
          renamed: res.renamed,
          message: res.message,
        };
      } catch (err) {
        return {
          ok: false,
          message: `安全导入共享资产失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(
    V33_SAFETY_IPC_CHANNELS.UNDO_SHARED_IMPORT,
    (input: { projectId: string; importId: string }) => {
      try {
        const res = sharedLib.undoImport(input);
        return { ok: true, ...res };
      } catch (err) {
        return {
          ok: false,
          message: `撤销共享资产导入失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );
}
