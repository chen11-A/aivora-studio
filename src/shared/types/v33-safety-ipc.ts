import type { CreativeChange, CreativeDecision, CreativeScope } from "./creative-decision";
import type { OutboundChange, OutboundPolicy } from "./outbound-rights";
import type { ProjectWorkspace } from "./domain";

/**
 * v3.3 Safety area IPC contract (owned exclusively by the safety worktree).
 * Spread automatically into IPC_CHANNELS, AivoraDesktopApi, and IPC_INVOKE_SPEC.
 */
export const V33_SAFETY_IPC_CHANNELS = {
  READ_CREATIVE_DECISIONS: "aivora:v33:safety:readCreativeDecisions",
  SAVE_CREATIVE_DECISION: "aivora:v33:safety:saveCreativeDecision",
  READ_OUTBOUND_POLICY: "aivora:v33:safety:readOutboundPolicy",
  SAVE_OUTBOUND_POLICY: "aivora:v33:safety:saveOutboundPolicy",
  PREVIEW_CLEANUP: "aivora:v33:safety:previewCleanup",
  EXECUTE_CLEANUP: "aivora:v33:safety:executeCleanup",
  LIST_QUARANTINE_JOURNAL: "aivora:v33:safety:listQuarantineJournal",
  RESTORE_QUARANTINE_ENTRIES: "aivora:v33:safety:restoreQuarantineEntries",
  PREVIEW_PURGE_QUARANTINE: "aivora:v33:safety:previewPurgeQuarantine",
  PURGE_QUARANTINE_ENTRIES: "aivora:v33:safety:purgeQuarantineEntries",
  LIST_SHARED_IMPORTS: "aivora:v33:safety:listSharedImports",
  IMPORT_SHARED_ASSET_SAFE: "aivora:v33:safety:importSharedAssetSafe",
  UNDO_SHARED_IMPORT: "aivora:v33:safety:undoSharedImport",
} as const;

export type V33CleanupCandidate = {
  path: string;
  relPath: string;
  kind: "asset" | "cache";
  size: number;
  mtimeMs: number;
  sha256: string;
  dev: string;
  ino: string;
  nlink: number;
  fileIdentity: string;
};

export type V33CleanupExecuteResult = {
  ok: boolean;
  removedFiles: number;
  freedBytes: number;
  skipped: number;
  rolledBack: number;
  manualReview: number;
  batchId?: string;
  message: string;
};

export type V33QuarantineStatus =
  | "quarantined"
  | "manual_review"
  | "rolled_back"
  | "restored"
  | "purged";

export type V33QuarantineJournalItem = {
  id: string;
  batchId: string;
  kind: "asset" | "cache";
  name: string;
  originalRelPath: string;
  quarantineRelPath: string;
  size: number;
  sha256: string;
  status: V33QuarantineStatus;
  reason: string | null;
  restoredRelPath: string | null;
  createdAt: string;
  updatedAt: string;
  conflicts: boolean;
  integrityOk: boolean;
  referencedNow: boolean;
  retentionDays: number;
  ageDays: number;
  purgeEligible: boolean;
};

export type V33QuarantineRestoreItemResult = {
  id: string;
  batchId: string;
  name: string;
  status: "restored" | "skipped";
  restoredRelPath?: string;
  renamed?: boolean;
  reason?: string;
};

export type V33QuarantineRestoreResult = {
  ok: boolean;
  restored: number;
  renamed: number;
  skipped: number;
  results: V33QuarantineRestoreItemResult[];
  message: string;
};

export type V33QuarantinePurgePreview = {
  ok: boolean;
  retentionDays: number;
  confirmationToken: string;
  eligible: V33QuarantineJournalItem[];
  blocked: Array<{ id: string; name: string; reason: string }>;
  totalBytes: number;
  message: string;
};

export type V33QuarantinePurgeResult = {
  ok: boolean;
  purged: number;
  skipped: number;
  freedBytes: number;
  message: string;
};

export type V33SharedImportJournalItem = {
  id: string;
  projectId: string;
  origin: string;
  sharedAssetId: string;
  sourceSha256: string | null;
  destRelPath: string | null;
  destCreated: boolean;
  assetId: string;
  assetAction: string;
  status: string;
  message: string | null;
  createdAt: string;
  updatedAt: string;
};

export type V33SafeSharedImportResult = {
  ok: boolean;
  workspace?: ProjectWorkspace;
  assetId?: string;
  importId?: string;
  destRelPath?: string | null;
  renamed?: boolean;
  message: string;
};

export type V33UndoSharedImportResult = {
  ok: boolean;
  workspace?: ProjectWorkspace;
  deletedFile?: boolean;
  retainedFileReason?: string;
  message: string;
};

export interface V33SafetyDesktopApi {
  readCreativeDecisions: (scope: CreativeScope) => Promise<CreativeDecision[]>;
  saveCreativeDecision: (change: CreativeChange) => Promise<CreativeDecision[]>;
  readOutboundPolicy: (projectId: string) => Promise<OutboundPolicy>;
  saveOutboundPolicy: (change: OutboundChange) => Promise<OutboundPolicy>;
  v33PreviewCleanup: (projectId: string) => Promise<{
    ok: boolean;
    candidates: V33CleanupCandidate[];
    message: string;
  }>;
  v33ExecuteCleanup: (
    projectId: string,
    approved: V33CleanupCandidate[],
  ) => Promise<V33CleanupExecuteResult>;
  v33ListQuarantineJournal: (
    projectId: string,
    options?: { retentionDays?: number; includeHistory?: boolean },
  ) => Promise<{ ok: boolean; items: V33QuarantineJournalItem[]; message?: string }>;
  v33RestoreQuarantineEntries: (input: {
    projectId: string;
    selected: Array<{ id?: string; batch: string; name: string; sha256: string }>;
    conflictPolicy?: "rename" | "skip";
  }) => Promise<V33QuarantineRestoreResult>;
  v33PreviewPurgeQuarantine: (input: {
    projectId: string;
    retentionDays?: number;
  }) => Promise<V33QuarantinePurgePreview>;
  v33PurgeQuarantineEntries: (input: {
    projectId: string;
    entryIds: string[];
    confirmationToken: string;
    confirmPermanentDelete: boolean;
    retentionDays?: number;
  }) => Promise<V33QuarantinePurgeResult>;
  v33ListSharedImports: (projectId: string) => Promise<{
    ok: boolean;
    items: V33SharedImportJournalItem[];
    message?: string;
  }>;
  v33ImportSharedAssetSafe: (input: {
    approvalId: string;
    projectId: string;
    sharedAssetId: string;
    targetName?: string;
    conflictPolicy?: "rename" | "reject";
  }) => Promise<V33SafeSharedImportResult>;
  v33UndoSharedImport: (input: {
    projectId: string;
    importId: string;
  }) => Promise<V33UndoSharedImportResult>;
}

export const V33_SAFETY_INVOKE_SPEC: {
  [K in keyof V33SafetyDesktopApi]: (typeof V33_SAFETY_IPC_CHANNELS)[keyof typeof V33_SAFETY_IPC_CHANNELS];
} = {
  readCreativeDecisions: V33_SAFETY_IPC_CHANNELS.READ_CREATIVE_DECISIONS,
  saveCreativeDecision: V33_SAFETY_IPC_CHANNELS.SAVE_CREATIVE_DECISION,
  readOutboundPolicy: V33_SAFETY_IPC_CHANNELS.READ_OUTBOUND_POLICY,
  saveOutboundPolicy: V33_SAFETY_IPC_CHANNELS.SAVE_OUTBOUND_POLICY,
  v33PreviewCleanup: V33_SAFETY_IPC_CHANNELS.PREVIEW_CLEANUP,
  v33ExecuteCleanup: V33_SAFETY_IPC_CHANNELS.EXECUTE_CLEANUP,
  v33ListQuarantineJournal: V33_SAFETY_IPC_CHANNELS.LIST_QUARANTINE_JOURNAL,
  v33RestoreQuarantineEntries: V33_SAFETY_IPC_CHANNELS.RESTORE_QUARANTINE_ENTRIES,
  v33PreviewPurgeQuarantine: V33_SAFETY_IPC_CHANNELS.PREVIEW_PURGE_QUARANTINE,
  v33PurgeQuarantineEntries: V33_SAFETY_IPC_CHANNELS.PURGE_QUARANTINE_ENTRIES,
  v33ListSharedImports: V33_SAFETY_IPC_CHANNELS.LIST_SHARED_IMPORTS,
  v33ImportSharedAssetSafe: V33_SAFETY_IPC_CHANNELS.IMPORT_SHARED_ASSET_SAFE,
  v33UndoSharedImport: V33_SAFETY_IPC_CHANNELS.UNDO_SHARED_IMPORT,
};
