import { dialog, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import path from "node:path";
import { SEAM_CONTINUATION_IPC_CHANNELS } from "../../shared/types/seam-continuation";
import type {
  AdoptSeamCandidateInput,
  AnalyzeSeamContinuationInput,
  ExportSeamFlowPackInput,
  ImportSeamCandidateInput,
  PreviewSeamCandidateInput,
  SubmitSeamApiInput,
} from "../../shared/types/seam-continuation";
import type { GenerationJobQueue } from "../jobs/job-queue";
import { renderSeamCandidateComparisonPreview } from "../media/seam-clip-extractor";
import { analyzeSeamContinuationTask, exportSeamContinuationFlowPack } from "../media/seam-continuation-pack";
import {
  adoptSeamContinuationCandidate,
  importSeamContinuationCandidate,
  submitSeamContinuationViaApi,
} from "../media/seam-continuation-service";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";
import { rejectSeamCandidate } from "../storage/seam-candidate-rejection";
import { undoSeamAdoption } from "../storage/seam-adoption-history";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";

const ALLOWED_FLOW_HOSTS = new Set(["flow.google.com", "labs.google"]);

function isSafeFlowUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" || !ALLOWED_FLOW_HOSTS.has(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export type SeamContinuationIpcDeps = {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  jobQueue: GenerationJobQueue;
  allowedRevealPaths: Set<string>;
  getWindow: () => BrowserWindow | null;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
};

export function registerSeamContinuationIpc(deps: SeamContinuationIpcDeps): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);

  handle(
    SEAM_CONTINUATION_IPC_CHANNELS.SEAM_ANALYZE_CONTINUATION,
    async (input: AnalyzeSeamContinuationInput) =>
      analyzeSeamContinuationTask({ projects: deps.projects, globalConfig: deps.globalConfig }, input),
  );

  handle(
    SEAM_CONTINUATION_IPC_CHANNELS.SEAM_EXPORT_FLOW_PACK,
    async (input: ExportSeamFlowPackInput) => {
      let targetDir = input.targetDir;
      if (!targetDir) {
        const win = deps.getWindow();
        if (!win) return { ok: false, message: "窗口不可用" };
        const chosen = await dialog.showOpenDialog(win, {
          title: "选择接缝补拍 Flow 素材包导出目录",
          properties: ["openDirectory", "createDirectory"],
        });
        if (chosen.canceled || !chosen.filePaths[0]) {
          return { ok: false, message: "已取消导出接缝包" };
        }
        targetDir = chosen.filePaths[0];
      }
      const res = await exportSeamContinuationFlowPack(
        { projects: deps.projects, globalConfig: deps.globalConfig },
        { ...input, targetDir },
      );
      if (res.ok && res.outputDir) {
        deps.allowedRevealPaths.add(path.resolve(res.outputDir));
      }
      if (res.ok && input.openFlowInBrowser) {
        const safeUrl = isSafeFlowUrl(input.flowUrl || "https://flow.google.com/");
        if (safeUrl) {
          await shell.openExternal(safeUrl);
          return { ...res, openedBrowser: true };
        }
      }
      return { ...res, openedBrowser: false };
    },
  );

  handle(
    SEAM_CONTINUATION_IPC_CHANNELS.SEAM_SUBMIT_API,
    async (input: SubmitSeamApiInput) =>
      submitSeamContinuationViaApi(
        { projects: deps.projects, globalConfig: deps.globalConfig, jobQueue: deps.jobQueue },
        input,
      ),
  );

  handle(
    SEAM_CONTINUATION_IPC_CHANNELS.SEAM_IMPORT_CANDIDATE,
    async (input: ImportSeamCandidateInput) => {
      let sourceFilePath = input.sourceFilePath;
      if (!sourceFilePath && !input.scanDropDir) {
        const win = deps.getWindow();
        if (!win) return { ok: false, message: "窗口不可用" };
        const chosen = await dialog.showOpenDialog(win, {
          title: "选择接缝补拍回流视频",
          properties: ["openFile"],
          filters: [{ name: "视频文件", extensions: ["mp4", "mov", "webm", "m4v", "mkv"] }],
        });
        if (chosen.canceled || !chosen.filePaths[0]) {
          return { ok: false, message: "已取消导入回片视频" };
        }
        sourceFilePath = chosen.filePaths[0];
      }
      return importSeamContinuationCandidate({ projects: deps.projects }, { ...input, sourceFilePath });
    },
  );

  handle(
    SEAM_CONTINUATION_IPC_CHANNELS.SEAM_PREVIEW_CANDIDATE,
    async (input: PreviewSeamCandidateInput) => {
      const ws = deps.projects.openProject(input.projectId);
      const nextShot = ws.shots.find((s) => s.id === input.nextShotId);
      const cand = nextShot?.performanceSheet?.seamContinuations?.find((c) => c.id === input.candidateId);
      if (!cand?.mediaPath) {
        return { ok: false, message: "该接缝候选尚无回片视频文件，请先回流或导入。" };
      }
      if (cand.prevShotId !== input.prevShotId || cand.nextShotId !== input.nextShotId || nextShot?.episodeId !== input.episodeId) return { ok: false, message: "候选不属于当前接缝或分集。" };
      const beforeDigest = computeEpisodeExportSnapshotDigest(ws, input.episodeId);
      const result = await renderSeamCandidateComparisonPreview({
        workspace: ws,
        projectDir: ws.dirPath,
        episodeId: input.episodeId,
        prevShotId: input.prevShotId,
        nextShotId: input.nextShotId,
        placement: cand.placement,
        candidateMediaPath: cand.mediaPath,
        candidateDurationSec: cand.durationSec,
        keepOriginalAudio: input.keepOriginalAudio,
        scope: input.scope,
      });
      const latest = deps.projects.openProject(input.projectId);
      const latestShot = latest.shots.find((shot) => shot.id === input.nextShotId);
      const latestCandidate = (latestShot?.seamState?.seamContinuations ?? latestShot?.performanceSheet?.seamContinuations)?.find((item) => item.id === input.candidateId);
      if (computeEpisodeExportSnapshotDigest(latest, input.episodeId) !== beforeDigest || !latestCandidate || latestCandidate.mediaSha256 !== cand.mediaSha256 || latestCandidate.status !== cand.status) return { ok: false, message: "预览期间分集或候选已变化，请重新准备对比。" };
      return result;
    },
  );

  handle(
    SEAM_CONTINUATION_IPC_CHANNELS.SEAM_ADOPT_CANDIDATE,
    async (input: AdoptSeamCandidateInput) => adoptSeamContinuationCandidate({ projects: deps.projects }, input),
  );
  handle(SEAM_CONTINUATION_IPC_CHANNELS.SEAM_REJECT_CANDIDATE, (input: { projectId: string; episodeId: string; nextShotId: string; candidateId: string }) => rejectSeamCandidate(deps.projects, input));
  handle(SEAM_CONTINUATION_IPC_CHANNELS.SEAM_UNDO_ADOPTION, (input: { projectId: string; episodeId: string; candidateId: string }) => undoSeamAdoption(deps.projects, input));
}
