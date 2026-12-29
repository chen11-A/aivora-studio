import type { ProjectWorkspace, TakeKind } from "./domain";

export type TailReceipt = {
  reviewId?: string;
  cut?: string;
  protectedRect?: [[number,number],[number,number]];
  calibration?: string;
  prompt: string;
  firstImage: string;
  lastImage: string;
  version: number;
  lockedFrames: number;
  flowSec: number;
  contact: { distanceCm: number; visibleCm: number; paperCm: number } | null;
};

export type ExternalPackExportResult = {
  tailReceipt?: TailReceipt;
  tasks?: import("../flow-notes").FlowTask[];
  localTaskId?: string;
  ok: boolean;
  outputDir?: string;
  nativeVideo?: {
    promptFile: string;
    manifestFile: string;
    firstFrameFile: string | null;
    promptSha256: string;
    spatialUse: "none" | "text" | "image" | "text+image";
  };
  exportedShotsCount?: number;
  excludedStillCount?: number;
  excludedSkipCount?: number;
  copiedFirstFramesCount?: number;
  missingFirstFramesCount?: number;
  message: string;
};

export type ExternalDropMatchItem = {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  mediaKind: Exclude<TakeKind, "speech">;
  detectedIndex: number | null;
  matchedShotId: string | null;
  matchedShotTitle: string | null;
  isDuplicate: boolean;
  sha256: string;
  provenanceStatus?: "matched" | "manual_review" | "unmatched";
  provenanceReason?: string;
};

export type ExternalDropScanResult = {
  ok: boolean;
  folderDir?: string;
  items: ExternalDropMatchItem[];
  matchedCount: number;
  unmatchedCount: number;
  duplicateCount: number;
  ignoredTempCount: number;
  message: string;
};

export type ExternalDropCommitItem = {
  filePath: string;
  shotId: string;
  mediaKind: Exclude<TakeKind, "speech">;
  /** SHA-256 captured at scan/confirmation time; commit MUST verify private staged bytes match this exact hash. */
  expectedSha256: string;
};

export type ExternalDropCommitInput = {
  projectId: string;
  episodeId: string;
  items: ExternalDropCommitItem[];
  /** @deprecated Ignored even for older clients; only explicit take selection can adopt a return. */
  overwriteSelectedVideo?: boolean;
};

export type ExternalDropCommitResult = {
  ok: boolean;
  importedCount: number;
  skippedCount: number;
  rejectedCount?: number;
  rejectedReasons?: string[];
  workspace?: ProjectWorkspace;
  message: string;
};

export type ExternalDownloadEvent = {
  inboxItemId?: string;
  filePath: string;
  fileName: string;
  sizeBytes: number;
  mediaKind: "video" | "image";
  sha256: string;
  detectedAt: string;
};

export type DownloadWatchState = {
  enabled: boolean;
  folderDir: string;
  defaultDir: string;
};
