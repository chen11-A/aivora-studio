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
  rejectSeamCandidate,
  submitSeamContinuationViaApi,
} from "../media/seam-continuation-service";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { undoSeamAdoption } from "../storage/seam-adoption-history";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";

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
        {
          projects: deps.projects, globalConfig: deps.globalConfig, jobQueue: deps.jobQueue,
          approve: async plan => {
            const win = deps.getWindow(), info = plan.outbound;
            if (!win || !info) return false;
            const answer = await dialog.showMessageBox(win, {
              type: "question", message: plan.shotTitle + " · 确认向以下服务发送一次？",
              detail: [info.recipient, plan.modelId, "凭据代次 " + info.generation,
                "预估 $" + (info.quotedCents / 100).toFixed(2), info.notice ?? "", ...info.files, plan.lockedInput.finalPrompt].join("\n"),
              buttons: ["取消", "确认发送"], defaultId: 0, cancelId: 0,
            });
            return answer.response === 1;
          },
        },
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
      const cand = (nextShot?.seamState?.seamContinuations ?? nextShot?.performanceSheet?.seamContinuations)?.find((c) => c.id === input.candidateId);
      if (!cand?.mediaPath) {
        return { ok: false, message: "该接缝候选尚无回片视频文件，请先回流或导入。" };
      }
      return renderSeamCandidateComparisonPreview({
        workspace: ws,
        projectDir: ws.dirPath,
        episodeId: input.episodeId,
        prevShotId: input.prevShotId,
        nextShotId: input.nextShotId,
        placement: cand.placement,
        candidateMediaPath: cand.mediaPath,
        candidateDurationSec: cand.durationSec,
        keepOriginalAudio: input.keepOriginalAudio,
      });
    },
  );

  handle(
    SEAM_CONTINUATION_IPC_CHANNELS.SEAM_REJECT_CANDIDATE,
    async (input: Parameters<typeof rejectSeamCandidate>[1]) => {
      try {
        return rejectSeamCandidate({ projects: deps.projects }, input);
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : "无法拒绝接缝候选" };
      }
    },
  );
  handle(
    SEAM_CONTINUATION_IPC_CHANNELS.SEAM_UNDO_ADOPTION,
    async (input: Parameters<typeof undoSeamAdoption>[1]) => {
      try {
        return undoSeamAdoption(deps.projects, input);
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : "无法撤销接缝采用" };
      }
    },
  );

  handle(
    SEAM_CONTINUATION_IPC_CHANNELS.SEAM_ADOPT_CANDIDATE,
    async (input: AdoptSeamCandidateInput) => adoptSeamContinuationCandidate({ projects: deps.projects }, input),
  );
}
