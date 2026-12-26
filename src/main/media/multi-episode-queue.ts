import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { ExportEpisodeResult, ExportMode } from "../../shared/ipc-contract";

import type { ProjectWorkspace } from "../../shared/types/domain";
import { type ProjectExportOptions } from "../../shared/types/project-export-options";
import { sha256FileSyncChunked } from "../storage/cas-file";

import type { ProjectStore } from "../storage/project-store";

import { hasPassedFormalDeliveryRecord } from "./delivery-journal";

import { type MergedFrameJumpCheckResult } from "./multi-episode-qc";

export type MultiEpisodeItemStatus = "pending" | "running" | "completed" | "failed";

export type BatchOutputOptions = ProjectExportOptions;

export type MultiEpisodeQueueItem = {
  episodeId: string;
  episodeTitle: string;
  orderIndex: number;
  status: MultiEpisodeItemStatus;
  snapshotDigest: string;
  exportMode?: ExportMode;
  qcVerified?: boolean;
  optionsRevision?: number;
  optionsContentSha256?: string;
  outputPath: string | null;
  outputSha256: string | null;
  errorMessage: string | null;
};

export type MultiEpisodeQueueState = {
  queueId: string;
  projectId: string;
  status: "idle" | "running" | "completed" | "partial_failed";
  episodeOrder: string[];
  outputDir: string;
  mergeAll: boolean;
  outputOptions?: BatchOutputOptions;
  optionsRevision?: number;
  optionsContentSha256?: string;
  mergedOutputPath: string | null;
  mergedOutputSha256: string | null;
  mergedFrameJumpCheck?: MergedFrameJumpCheckResult | null;
  items: MultiEpisodeQueueItem[];
  updatedAt: string;
};

export type MultiEpisodeRunReport = {
  ok: boolean;
  queue: MultiEpisodeQueueState;
  rerenderedCount: number;
  skippedVerifiedCount: number;
  failedEpisodeIds: string[];
  mergedOutputPath: string | null;
  mergedFrameJumpCheck?: MergedFrameJumpCheckResult | null;
  message: string;
};

export function computeOptionsSha256(options: BatchOutputOptions): string {
  return createHash("sha256").update(JSON.stringify(options)).digest("hex");
}

export async function mergedOutputSha256(filePath: string): Promise<string> {
  const stat = await lstat(filePath);
  if (!stat.isFile() || stat.size === 0) throw new Error("合片文件为空或不是普通文件。");
  // A compilation can be hours long. Hash it incrementally without blocking the desktop main thread.
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

export async function getVerifiedMergedOutput(
  previous: MultiEpisodeQueueState,
  outputDir: string,
): Promise<Pick<MultiEpisodeQueueState, "mergedOutputPath" | "mergedOutputSha256"> | null> {
  const { mergedOutputPath, mergedOutputSha256: savedSha } = previous;
  if (
    !mergedOutputPath ||
    !savedSha ||
    path.dirname(path.resolve(mergedOutputPath)) !== path.resolve(outputDir)
  ) {
    return null;
  }
  try {
    if ((await mergedOutputSha256(mergedOutputPath)) === savedSha) {
      return { mergedOutputPath, mergedOutputSha256: savedSha };
    }
  } catch {
    // Missing, empty or unreadable output must be rebuilt from the verified episodes.
  }
  return null;
}

export function persistQueueState(projects: ProjectStore, state: MultiEpisodeQueueState): void {
  projects.withProjectDb(state.projectId, (db) => {
    db.run(
      `INSERT INTO multi_episode_export_queues
        (queue_id, project_id, status, episode_order_json, items_json, output_dir, merge_all, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(queue_id) DO UPDATE SET
         status = excluded.status,
         episode_order_json = excluded.episode_order_json,
         items_json = excluded.items_json,
         output_dir = excluded.output_dir,
         merge_all = excluded.merge_all,
         updated_at = excluded.updated_at`,
      state.queueId,
      state.projectId,
      state.status,
      JSON.stringify(state.episodeOrder),
      JSON.stringify({
        items: state.items,
        mergedOutputPath: state.mergedOutputPath,
        mergedOutputSha256: state.mergedOutputSha256,
        mergedFrameJumpCheck: state.mergedFrameJumpCheck ?? null,
        outputOptions: state.outputOptions,
        optionsRevision: state.optionsRevision,
        optionsContentSha256: state.optionsContentSha256,
      }),
      state.outputDir,
      state.mergeAll ? 1 : 0,
      state.updatedAt,
    );
  });
}

export function loadMultiEpisodeQueue(
  projects: ProjectStore,
  projectId: string,
  queueId?: string,
): MultiEpisodeQueueState | null {
  return projects.withProjectDb(projectId, (db) => {
    const row = queueId
      ? db.get<Record<string, unknown>>(
          `SELECT * FROM multi_episode_export_queues WHERE project_id = ? AND queue_id = ?`,
          projectId,
          queueId,
        )
      : db.get<Record<string, unknown>>(
          `SELECT * FROM multi_episode_export_queues WHERE project_id = ? ORDER BY updated_at DESC LIMIT 1`,
          projectId,
        );
    if (!row) return null;
    const parsedItems = JSON.parse(String(row.items_json ?? "{}")) as {
      items?: MultiEpisodeQueueItem[];
      mergedOutputPath?: string | null;
      mergedOutputSha256?: string | null;
      mergedFrameJumpCheck?: MergedFrameJumpCheckResult | null;
      outputOptions?: BatchOutputOptions;
      optionsRevision?: number;
      optionsContentSha256?: string;
    };
    return {
      queueId: String(row.queue_id),
      projectId: String(row.project_id),
      status: String(row.status ?? "idle") as MultiEpisodeQueueState["status"],
      episodeOrder: JSON.parse(String(row.episode_order_json ?? "[]")) as string[],
      outputDir: String(row.output_dir ?? ""),
      mergeAll: Number(row.merge_all ?? 0) === 1,
      mergedOutputPath: parsedItems.mergedOutputPath ?? null,
      mergedOutputSha256: parsedItems.mergedOutputSha256 ?? null,
      mergedFrameJumpCheck: parsedItems.mergedFrameJumpCheck ?? null,
      outputOptions: parsedItems.outputOptions,
      optionsRevision: parsedItems.optionsRevision,
      optionsContentSha256: parsedItems.optionsContentSha256,
      items: parsedItems.items ?? [],
      updatedAt: String(row.updated_at ?? ""),
    };
  });
}

/**
 * Reuse gate for multi-episode resume:
 * ONLY reuses a previously completed file when ALL of the following match:
 * 1. Exact same `snapshotDigest` (no script/edit/take drift).
 * 2. Exact same `exportMode` (a `preview` file can NEVER be reused for a `formal` run).
 * 3. Exact same `optionsContentSha256` & `optionsRevision` (any change in project export options
 *    forces re-render without overwriting the old file).
 * 4. For `formal` runs: explicit passing QC (`item.qcVerified === true`), PLUS when using the
 *    real exporter, a matching `published` formal record in `export_delivery_records` with passed QC.
 * 5. The file still exists on disk and its SHA-256 matches `item.outputSha256`.
 */
export function isVerifiedCompletedItem(
  item: MultiEpisodeQueueItem,
  currentDigest: string,
  requiredMode: ExportMode,
  currentOptionsSha256: string,
  currentOptionsRevision: number | undefined,
  projects: ProjectStore,
  projectId: string,
  hasCustomExporter: boolean,
): boolean {
  if (item.status !== "completed" || !item.outputPath || !item.outputSha256) return false;
  if (item.snapshotDigest !== currentDigest) return false;
  if (item.exportMode !== requiredMode) return false;
  if (item.optionsContentSha256 && item.optionsContentSha256 !== currentOptionsSha256) return false;
  if (
    currentOptionsRevision !== undefined &&
    item.optionsRevision !== undefined &&
    item.optionsRevision !== currentOptionsRevision
  ) {
    return false;
  }
  if (requiredMode === "formal") {
    if (item.qcVerified !== true) return false;
    if (!hasCustomExporter) {
      const hasFormalRecord = projects.withProjectDb(projectId, (db) =>
        hasPassedFormalDeliveryRecord(db, projectId, item.episodeId, currentDigest, item.outputSha256!),
      );
      if (!hasFormalRecord) return false;
    }
  }
  if (!existsSync(item.outputPath)) return false;
  try {
    return sha256FileSyncChunked(item.outputPath) === item.outputSha256;
  } catch {
    return false;
  }
}

export type EpisodeExportRunner = (params: {
  workspace: ProjectWorkspace;
  projectDir: string;
  episodeId: string;
  outputPath: string;
  exportMode: ExportMode;
  runQc: boolean;
  projects?: ProjectStore;
  requireHumanSignOff?: boolean;
  outputOptions: BatchOutputOptions;
}) => Promise<ExportEpisodeResult>;
