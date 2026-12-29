import { verifyDeliveryStatus } from "../media/verify-delivery";
import { episodeReviewIssue } from "../../shared/delivery-selection";
import { deliveryIntegrityProblem } from "../media/delivery-integrity";
import { listeningIssue, listeningShots, type EpisodeReviewInput } from "../../shared/dialogue-listening";
import { resolveActiveVisualTake, resolveEffectiveSpeechTake } from "../../shared/media-selection";
import { probeFfmpegStatus } from "../media/ffmpeg-locator";
import { validateNativeDialogueSources } from "../media/native-dialogue-gate";
import type { IpcMainInvokeEvent } from "electron";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type {
  EpisodeContentQcResult,
  RunMultiEpisodeDeliveryInput,
  RunMultiEpisodeDeliveryResult,
} from "../../shared/types/delivery";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { ExportWriteGuard } from "../media/export-guard";
import { runEpisodeContentAndSubtitleQc } from "../media/content-qc";
import { hasEpisodeReviewSignOff, recordEpisodeReviewSignOff } from "../media/delivery-journal";
import {
  loadMultiEpisodeQueue,
  runOrResumeMultiEpisodeExport,
} from "../media/multi-episode-exporter";
import { readProjectExportOptionsInDb } from "../storage/project-export-options";
import type { ProjectStore } from "../storage/project-store";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";

export type DeliveryIpcDeps = {
  projects: ProjectStore;
  allowedRevealPaths: Set<string>;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
};

/**
 * Confines multi-episode delivery directories strictly under `<projectDir>/exports/`
 * so renderer inputs can never create directories or grant reveal access outside the project.
 */
function resolveConfinedExportsDir(projectDir: string, requestedDir?: string): string {
  const exportsRoot = path.resolve(projectDir, "exports");
  if (!requestedDir?.trim()) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    return path.join(exportsRoot, `delivery-${stamp}`);
  }
  const candidate = path.resolve(requestedDir.trim());
  const rel = path.relative(exportsRoot, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("多集导出目录必须位于当前作品的 exports/ 目录内");
  }
  return candidate;
}

export function registerDeliveryIpcHandlers(deps: DeliveryIpcDeps): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);
  // Count batch deliveries for the same MCP write gate without replacing single-export cancellation.
  const batchGuard = new ExportWriteGuard();

  handle(IPC_CHANNELS.DELIVERY_LOAD_QUEUE, (projectId: string) =>
    loadMultiEpisodeQueue(deps.projects, projectId),
  );

  handle(
    IPC_CHANNELS.DELIVERY_RUN_MULTI_EPISODE,
    async (input: RunMultiEpisodeDeliveryInput): Promise<RunMultiEpisodeDeliveryResult> => {
      try {
        const ws = deps.projects.openProject(input.projectId);
        if (batchGuard.isExporting()) throw new Error("已有多集任务在运行，请等待完成后再操作。");
        if (!input.episodeIds.length || new Set(input.episodeIds).size !== input.episodeIds.length ||
            input.episodeIds.some(id => !ws.episodes.some(e => e.id === id))) throw new Error("请重新选择本作品内的有效分集。");
        const existingQueue = input.queueId
          ? loadMultiEpisodeQueue(deps.projects, input.projectId, input.queueId)
          : null;
        if (existingQueue?.items.some(it => it.outputPath && path.dirname(path.resolve(it.outputPath)) !== path.resolve(existingQueue.outputDir)))
          throw new Error("原批次分集路径不在该批次目录，请新建批次。");
        const requestedMode = input.exportMode ?? "preview";
        if (requestedMode !== "preview" && requestedMode !== "formal") throw new Error("导出模式无效。");
        if (input.queueId && (!existingQueue || existingQueue.mergeAll !== input.mergeAll ||
            existingQueue.items.some(it => it.exportMode !== requestedMode) ||
            JSON.stringify(existingQueue.episodeOrder) !== JSON.stringify(input.episodeIds))) {
          throw new Error("原批次的模式、顺序或合片设置不一致，请新建批次。");
        }
        const effectiveRunQc = requestedMode === "formal" ? true : (input.runQc ?? false);

        // Main-process formal delivery gate: every episode MUST have persisted human sign-off for its current snapshot!
        if (requestedMode === "formal") {
          const unsignedTitles: string[] = [];
          for (const epId of input.episodeIds) {
            const issue = episodeReviewIssue(ws, epId);
            if (issue) throw new Error(issue);
            const digest = computeEpisodeExportSnapshotDigest(ws, epId);
            const signed = deps.projects.withProjectDb(input.projectId, (db) =>
              hasEpisodeReviewSignOff(db, epId, digest),
            );
            if (!signed) {
              const title = ws.episodes.find((e) => e.id === epId)?.title ?? epId;
              unsignedTitles.push(title);
            }
          }
          if (unsignedTitles.length > 0) {
            return {
              ok: false,
              queue: existingQueue,
              rerenderedCount: 0,
              skippedVerifiedCount: 0,
              failedEpisodeIds: [],
              mergedOutputPath: null,
              message: `正式多集交付已拦截：以下分集尚未完成当前版本的人工审片确认（${unsignedTitles.slice(0, 3).join("、")}）；请先审片确认或改用试片导出。`,
            };
          }
        }

        const outputDir = existingQueue?.outputDir
          ? resolveConfinedExportsDir(ws.dirPath, existingQueue.outputDir)
          : resolveConfinedExportsDir(ws.dirPath, input.outputDir);
        mkdirSync(outputDir, { recursive: true });
        deps.allowedRevealPaths.add(path.resolve(outputDir));

        const exportOptions = deps.projects.withProjectDb(input.projectId, (db) =>
          readProjectExportOptionsInDb(db, input.projectId),
        );
        const report = await batchGuard.runGuarded(() =>
          runOrResumeMultiEpisodeExport({
            projects: deps.projects,
            projectId: input.projectId,
            episodeIds: input.episodeIds,
            outputDir,
            queueId: input.queueId,
            exportMode: requestedMode,
            runQc: effectiveRunQc,
            mergeAll: input.mergeAll,
            outputOptions: exportOptions.options,
            expectedOptionsRevision: exportOptions.revision,
            expectedOptionsSha256: exportOptions.contentSha256,
          }),
        );

        if (report.mergedOutputPath) {
          deps.allowedRevealPaths.add(path.resolve(report.mergedOutputPath));
        }
        for (const item of report.queue.items) {
          if (item.outputPath) deps.allowedRevealPaths.add(path.resolve(item.outputPath));
        }

        return {
          ok: report.ok,
          queue: report.queue,
          rerenderedCount: report.rerenderedCount,
          skippedVerifiedCount: report.skippedVerifiedCount,
          failedEpisodeIds: report.failedEpisodeIds,
          mergedOutputPath: report.mergedOutputPath,
          message: report.message,
        };
      } catch (err) {
        return {
          ok: false,
          queue: loadMultiEpisodeQueue(deps.projects, input.projectId, input.queueId),
          rerenderedCount: 0,
          skippedVerifiedCount: 0,
          failedEpisodeIds: [],
          mergedOutputPath: null,
          message: `多集交付失败：${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
  );

  handle(
    IPC_CHANNELS.DELIVERY_RUN_CONTENT_QC,
    (input: { projectId: string; episodeId: string; humanSignedOff?: boolean; verifyDelivery?: boolean }): EpisodeContentQcResult => {
      const ws = deps.projects.openProject(input.projectId);
      const digest = computeEpisodeExportSnapshotDigest(ws, input.episodeId);
      const persistedSignedOff = deps.projects.withProjectDb(input.projectId, (db) =>
        hasEpisodeReviewSignOff(db, input.episodeId, digest),
      );
      const report = runEpisodeContentAndSubtitleQc({
        workspace: ws,
        episodeId: input.episodeId,
        humanSignedOff: persistedSignedOff,
      });
      return input.verifyDelivery ? { ...report, verification: verifyDeliveryStatus(deps.projects, ws, report, deps.allowedRevealPaths) } : report;
    },
  );

  handle(
    IPC_CHANNELS.DELIVERY_SIGN_OFF_EPISODE,
    async (input: EpisodeReviewInput) => {
      const ws = deps.projects.openProject(input.projectId);
      const snapshotDigest = computeEpisodeExportSnapshotDigest(ws, input.episodeId);
      const reviewIssue = episodeReviewIssue(ws, input.episodeId);
      if (reviewIssue) return { ok: false, snapshotDigest, message: reviewIssue };
      const issue = listeningIssue(ws, input, snapshotDigest);
      if (issue) return { ok: false, snapshotDigest, message: issue };
      const contentQc = runEpisodeContentAndSubtitleQc({
        workspace: ws,
        episodeId: input.episodeId,
        humanSignedOff: false,
      });
      if (!contentQc.ok) {
        const blockingDetails = contentQc.issues
          .filter((i) => i.severity === "error")
          .slice(0, 3)
          .map((i) =>
            i.shotIndex > 0 ? `第 ${i.shotIndex} 镜「${i.shotTitle}」${i.message}` : `${i.shotTitle}：${i.message}`,
          )
          .join("；");
        return {
          ok: false,
          snapshotDigest: contentQc.snapshotDigest,
          message: `当前分集仍有 ${contentQc.errorCount} 项阻塞问题，修复后才能确认审片：${blockingDetails}${contentQc.errorCount > 3 ? "等" : ""}。`,
        };
      }
      const shots = listeningShots(ws, input.episodeId);
      if (shots.length) {
        const ff = await probeFfmpegStatus();
        if (!ff.ffmpegPath || !ff.ffprobePath) return { ok: false, snapshotDigest, message: ff.message };
        const failure = await validateNativeDialogueSources({
          shots: shots.map(shot => ({
            shot, take: resolveActiveVisualTake(shot, ws.takes),
            speechTake: resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take,
          })),
          projectDir: ws.dirPath, ffmpegPath: ff.ffmpegPath, ffprobePath: ff.ffprobePath,
        });
        if (failure) return { ok: false, snapshotDigest, message: failure };
      }
      const latest = deps.projects.openProject(input.projectId);
      const problem = deliveryIntegrityProblem(deps.projects, latest, input.episodeId, true);
      if (problem) return { ok: false, snapshotDigest, message: problem };
      if (latest.dirPath !== ws.dirPath || computeEpisodeExportSnapshotDigest(latest, input.episodeId) !== snapshotDigest) {
        return { ok: false, snapshotDigest, message: "核验期间版本已变化，请重新试听。" };
      }
      deps.projects.withProjectDb(input.projectId, (db) => {
        recordEpisodeReviewSignOff(db, input.episodeId, contentQc.snapshotDigest);
      });
      return {
        ok: true,
        snapshotDigest: contentQc.snapshotDigest,
        workspace: deps.projects.openProject(input.projectId),
        message: "已记录当前版本人工审片确认；如后续修改剧本、剪点、台词或素材，该确认将自动失效。",
      };
    },
  );
}
