import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { ExportEpisodeResult, ExportMode } from "../../shared/ipc-contract";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { ProjectExportOptionsSchema, type ProjectExportOptions } from "../../shared/types/project-export-options";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { publishFileExclusively } from "../storage/exclusive-file-staging";
import type { ProjectStore } from "../storage/project-store";
import { markChangedOutputItem, stopChangedOutputQueue } from "./multi-episode-options-guard";
import { hasPassedFormalDeliveryRecord } from "./delivery-journal";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { isPassingTechQcReport } from "./multi-episode-qc";
import { buildAigcMetadataFfmpegArgs } from "./aigc-compliance";
import { BASE_FFMPEG } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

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
  mergedOutputPath: string | null;
  mergedOutputSha256: string | null;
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
  message: string;
};

async function mergedOutputSha256(filePath: string): Promise<string> {
  const stat = await lstat(filePath);
  if (!stat.isFile() || stat.size === 0) throw new Error("合片文件为空或不是普通文件。");
  // A compilation can be hours long. Hash it incrementally without blocking the desktop main thread.
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

async function getVerifiedMergedOutput(
  previous: MultiEpisodeQueueState,
  outputDir: string,
): Promise<Pick<MultiEpisodeQueueState, "mergedOutputPath" | "mergedOutputSha256"> | null> {
  const { mergedOutputPath, mergedOutputSha256: savedSha } = previous;
  if (!mergedOutputPath || !savedSha || path.dirname(path.resolve(mergedOutputPath)) !== path.resolve(outputDir)) {
    return null;
  }
  try {
    if (await mergedOutputSha256(mergedOutputPath) === savedSha) {
      return { mergedOutputPath, mergedOutputSha256: savedSha };
    }
  } catch {
    // Missing, empty or unreadable output must be rebuilt from the verified episodes.
  }
  return null;
}

function persistQueueState(projects: ProjectStore, state: MultiEpisodeQueueState): void {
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
        outputOptions: state.outputOptions,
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
      outputOptions?: BatchOutputOptions;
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
      outputOptions: parsedItems.outputOptions, items: parsedItems.items ?? [], updatedAt: String(row.updated_at ?? ""),
    };
  });
}

/**
 * Reuse gate for multi-episode resume:
 * ONLY reuses a previously completed file when ALL of the following match:
 * 1. Exact same `snapshotDigest` (no script/edit/take drift).
 * 2. Exact same `exportMode` (a `preview` file can NEVER be reused for a `formal` run).
 * 3. For `formal` runs: explicit passing QC (`item.qcVerified === true`), PLUS when using the
 *    real exporter, a matching `published` formal record in `export_delivery_records` with passed QC.
 * 4. The file still exists on disk and its SHA-256 matches `item.outputSha256`.
 */
function isVerifiedCompletedItem(
  item: MultiEpisodeQueueItem,
  currentDigest: string,
  requiredMode: ExportMode,
  projects: ProjectStore,
  projectId: string,
  hasCustomExporter: boolean,
): boolean {
  if (item.status !== "completed" || !item.outputPath || !item.outputSha256) return false;
  if (item.snapshotDigest !== currentDigest) return false;
  if (item.exportMode !== requiredMode) return false;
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

/**
 * Multi-Episode Persistent Export Queue & Crash/Failure Resume (Stage 5 Open Gate):
 * - Persists queue order, per-episode status, snapshot digest, exportMode, qcVerified, and output SHA-256 to SQLite after every episode.
 * - On resume after failure/restart, verifies every previously completed episode file on disk (SHA-256 + snapshotDigest + exportMode + formal QC record)
 *   and skips verified files with ZERO re-render, re-rendering ONLY failed/missing/modified/mode-upgraded episodes!
 * - Optionally merges all verified episodes in exact queue order into a single concatenated MP4.
 */
export async function runOrResumeMultiEpisodeExport(input: {
  projects: ProjectStore;
  projectId: string;
  episodeIds: string[];
  outputDir: string;
  queueId?: string;
  exportMode?: ExportMode;
  runQc?: boolean;
  mergeAll?: boolean;
  outputOptions?: BatchOutputOptions;
  expectedOptionsRevision?: number;
  exporter?: EpisodeExportRunner;
}): Promise<MultiEpisodeRunReport> {
  const ws = input.projects.openProject(input.projectId);
  const exportMode: ExportMode = input.exportMode ?? "formal";
  const runQc = input.runQc ?? false;
  const hasCustomExporter = Boolean(input.exporter);
  const exporter: EpisodeExportRunner =
    input.exporter ??
    ((args) =>
      exportEpisodeToMp4({
        workspace: args.workspace,
        projectDir: args.projectDir,
        episodeId: args.episodeId,
        outputPath: args.outputPath,
        exportMode: args.exportMode,
        runQc: args.runQc,
        projects: args.projects,
        requireHumanSignOff: args.requireHumanSignOff,
        ...args.outputOptions,
      }));

  mkdirSync(input.outputDir, { recursive: true });
  const existing = input.queueId
    ? loadMultiEpisodeQueue(input.projects, input.projectId, input.queueId)
    : null;
  const existingByEp = new Map((existing?.items ?? []).map((it) => [it.episodeId, it]));
  const outputOptions = ProjectExportOptionsSchema.parse(input.outputOptions ?? {});
  const sameOptions = Boolean(existing?.outputOptions && JSON.stringify(existing.outputOptions) === JSON.stringify(outputOptions));

  const queueId = existing?.queueId ?? `meq_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const items: MultiEpisodeQueueItem[] = input.episodeIds.map((epId, idx) => {
    const ep = ws.episodes.find((e) => e.id === epId);
    const prev = existingByEp.get(epId);
    const currentDigest = computeEpisodeExportSnapshotDigest(ws, epId);
    if (prev && sameOptions && isVerifiedCompletedItem(prev, currentDigest, exportMode, input.projects, input.projectId, hasCustomExporter)) {
      return { ...prev, orderIndex: idx, episodeTitle: ep?.title ?? prev.episodeTitle };
    }
    return {
      episodeId: epId,
      episodeTitle: ep?.title ?? `第 ${idx + 1} 集`,
      orderIndex: idx,
      status: "pending",
      snapshotDigest: currentDigest,
      exportMode,
      qcVerified: false,
      outputPath: null,
      outputSha256: null,
      errorMessage: null,
    };
  });

  const shouldMerge = Boolean(input.mergeAll && items.length >= 2);
  const previousMerge = existing && shouldMerge &&
    existing.episodeOrder.length === input.episodeIds.length &&
    existing.episodeOrder.every((id, idx) => id === input.episodeIds[idx]) &&
    items.every((item) => item.status === "completed")
    ? await getVerifiedMergedOutput(existing, input.outputDir)
    : null;

  const state: MultiEpisodeQueueState = {
    queueId,
    projectId: input.projectId,
    status: "running",
    episodeOrder: [...input.episodeIds], outputDir: input.outputDir, mergeAll: Boolean(input.mergeAll),
    outputOptions, mergedOutputPath: previousMerge?.mergedOutputPath ?? null,
    mergedOutputSha256: previousMerge?.mergedOutputSha256 ?? null,
    items,
    updatedAt: new Date().toISOString(),
  };
  persistQueueState(input.projects, state);

  let rerenderedCount = 0;
  let skippedVerifiedCount = 0;
  const failedEpisodeIds: string[] = [];

  for (let i = 0; i < state.items.length; i += 1) {
    const item = state.items[i]!;
    if (stopChangedOutputQueue(input, state.items.slice(i), failedEpisodeIds)) break;
    const currentDigest = computeEpisodeExportSnapshotDigest(ws, item.episodeId);
    if (isVerifiedCompletedItem(item, currentDigest, exportMode, input.projects, input.projectId, hasCustomExporter)) {
      skippedVerifiedCount += 1;
      continue;
    }

    item.status = "running";
    item.errorMessage = null;
    state.mergedOutputPath = null;
    state.mergedOutputSha256 = null;
    state.updatedAt = new Date().toISOString();
    persistQueueState(input.projects, state);

    const safeTitle = item.episodeTitle.replace(/[<>:"/\\|?*]/g, "_").slice(0, 32);
    const baseName = `${String(i + 1).padStart(2, "0")}_${safeTitle}_${currentDigest.slice(0, 8)}`;
    let targetPath = path.join(input.outputDir, `${baseName}.mp4`);
    for (let seq = 2; existsSync(targetPath) && seq <= 99; seq += 1) {
      targetPath = path.join(input.outputDir, `${baseName}_${seq}.mp4`);
    }

    try {
      const effectiveRunQc = exportMode === "formal" ? true : runQc;
      const res = await exporter({
        workspace: ws,
        projectDir: ws.dirPath,
        episodeId: item.episodeId,
        outputPath: targetPath,
        exportMode,
        runQc: effectiveRunQc,
        projects: input.projects,
        requireHumanSignOff: exportMode === "formal",
        outputOptions,
      });
      if (res.ok && res.outputPath && existsSync(res.outputPath)) {
        rerenderedCount += 1;
        item.status = "completed";
        item.snapshotDigest = currentDigest;
        item.exportMode = exportMode;
        item.qcVerified = isPassingTechQcReport(res.qcReport);
        item.outputPath = res.outputPath;
        item.outputSha256 = sha256FileSyncChunked(res.outputPath);
        item.errorMessage = null;
      } else {
        item.status = "failed";
        item.exportMode = exportMode;
        item.qcVerified = false;
        item.errorMessage = res.message || "分集导出失败";
        failedEpisodeIds.push(item.episodeId);
      }
    } catch (err) {
      item.status = "failed";
      item.exportMode = exportMode;
      item.qcVerified = false;
      item.errorMessage = err instanceof Error ? err.message : String(err);
      failedEpisodeIds.push(item.episodeId);
    }

    markChangedOutputItem(input, item, failedEpisodeIds);
    state.updatedAt = new Date().toISOString();
    persistQueueState(input.projects, state);
  }

  let mergeErrorMsg: string | null = null;
  if (failedEpisodeIds.length === 0 && shouldMerge && !state.mergedOutputPath) {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
      state.status = "partial_failed";
      state.updatedAt = new Date().toISOString();
      persistQueueState(input.projects, state);
      return {
        ok: false,
        queue: state,
        rerenderedCount,
        skippedVerifiedCount,
        failedEpisodeIds,
        mergedOutputPath: null,
        message: "分集已导出，但合并成片时找不到 FFmpeg。",
      };
    }
    const stageId = randomUUID();
    const listFile = path.join(input.outputDir, `.concat-${stageId}.txt`);
    const stageMerged = path.join(input.outputDir, `.merged-${stageId}.mp4`);
    const mergeStem = `合集成片_${queueId.slice(-6)}`;
    let finalMerged = path.join(input.outputDir, `${mergeStem}.mp4`);
    for (let seq = 2; existsSync(finalMerged) && seq <= 99; seq += 1) {
      finalMerged = path.join(input.outputDir, `${mergeStem}_${String(seq).padStart(2, "0")}.mp4`);
    }
    try {
      let canStreamCopy = true;
      let refSig: string | null = null;
      let refW = 1920;
      let refH = 1080;
      for (const it of state.items) {
        const probeOut = (
          await runMediaBinary(ff.ffprobePath, [
            "-v", "error", "-show_streams", "-show_format", "-of", "json", it.outputPath!,
          ])
        ).stdout;
        const info = JSON.parse(probeOut) as {
          streams?: Array<{
            codec_type?: string;
            codec_name?: string;
            width?: number;
            height?: number;
            pix_fmt?: string;
            r_frame_rate?: string;
            sample_rate?: string;
            channels?: number;
            duration?: string;
          }>;
        };
        const vs = info.streams?.find((s) => s.codec_type === "video");
        const as = info.streams?.find((s) => s.codec_type === "audio");
        if (!vs || !as) {
          canStreamCopy = false;
          break;
        }
        const sig = `${vs.codec_name}|${vs.width}x${vs.height}|${vs.pix_fmt}|${vs.r_frame_rate}|${as.codec_name}|${as.sample_rate}|${as.channels}`;
        if (!refSig) {
          refSig = sig;
          refW = vs.width ?? 1920;
          refH = vs.height ?? 1080;
        } else if (sig !== refSig) {
          canStreamCopy = false;
        }
        const vDur = Number(vs.duration ?? 0);
        const aDur = Number(as.duration ?? 0);
        if (vDur > 0 && aDur > 0 && Math.abs(vDur - aDur) > 0.08) {
          canStreamCopy = false;
        }
      }

      if (canStreamCopy) {
        const lines = state.items.map((it) => `file '${it.outputPath!.replaceAll("'", "'\\''")}'`).join("\n") + "\n";
        writeFileSync(listFile, lines, "utf8");
        await runMediaBinary(ff.ffmpegPath, [
          ...BASE_FFMPEG,
          "-f", "concat", "-safe", "0", "-i", listFile,
          "-c", "copy", ...(outputOptions.aigcLabeling ? buildAigcMetadataFfmpegArgs() : []), "-movflags", outputOptions.aigcLabeling ? "+faststart+use_metadata_tags" : "+faststart", stageMerged,
        ]);
      } else {
        // Normalize heterogeneous/drifted episodes via filter_complex concat so mixed GPU/CPU or AAC padding never glitches
        const concatArgs: string[] = [...BASE_FFMPEG];
        const filterSteps: string[] = [];
        const concatLabels: string[] = [];
        for (let idx = 0; idx < state.items.length; idx += 1) {
          concatArgs.push("-i", state.items[idx]!.outputPath!);
          filterSteps.push(
            `[${idx}:v:0]scale=${refW}:${refH}:force_original_aspect_ratio=decrease,pad=${refW}:${refH}:(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p,setsar=1[mv${idx}]`,
          );
          filterSteps.push(
            `[${idx}:a:0]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo[ma${idx}]`,
          );
          concatLabels.push(`[mv${idx}][ma${idx}]`);
        }
        filterSteps.push(`${concatLabels.join("")}concat=n=${state.items.length}:v=1:a=1[vout][aout]`);
        concatArgs.push(
          "-filter_complex", filterSteps.join(";"),
          "-map", "[vout]", "-map", "[aout]",
          "-c:v", "libx264", "-preset", "fast", "-crf", "20", "-pix_fmt", "yuv420p",
          "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
          ...(outputOptions.aigcLabeling ? buildAigcMetadataFfmpegArgs() : []), "-movflags", outputOptions.aigcLabeling ? "+faststart+use_metadata_tags" : "+faststart", stageMerged,
        );
        await runMediaBinary(ff.ffmpegPath, concatArgs);
      }

      let publishedSha: string | null = null;
      const pub = await publishFileExclusively(stageMerged, finalMerged, {
        beforeLink: async (tempPath) => {
          publishedSha = await mergedOutputSha256(tempPath);
        },
      });
      state.mergedOutputPath = pub.outputPath;
      state.mergedOutputSha256 = publishedSha;
    } catch (err) {
      mergeErrorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      try { rmSync(listFile, { force: true }); } catch { /* ignore */ }
      try { rmSync(stageMerged, { force: true }); } catch { /* ignore */ }
    }
  }

  const ok = failedEpisodeIds.length === 0 && !mergeErrorMsg;
  state.status = ok ? "completed" : "partial_failed";
  state.updatedAt = new Date().toISOString();
  persistQueueState(input.projects, state);

  return {
    ok,
    queue: state,
    rerenderedCount,
    skippedVerifiedCount,
    failedEpisodeIds,
    mergedOutputPath: state.mergedOutputPath,
    message: mergeErrorMsg
      ? `分集已全部导出，但多集合片失败：${mergeErrorMsg}`
      : failedEpisodeIds.length === 0
        ? `多集导出完成：本次新渲染 ${rerenderedCount} 集，复用已校验成片 ${skippedVerifiedCount} 集${state.mergedOutputPath ? "，并已按序合片" : ""}。`
        : `多集导出部分失败：新渲染 ${rerenderedCount} 集，复用已校验 ${skippedVerifiedCount} 集，失败 ${failedEpisodeIds.length} 集（修复后可直接续跑，不重渲已通过分集）。`,
  };
}
