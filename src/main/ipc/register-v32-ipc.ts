import { listEpisodeShotFeedback, updateShotFeedbackStatus } from "../storage/feedback-annotations";
import type { IpcMainInvokeEvent } from "electron";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { ConfirmUnknownTextLedgerReview } from "../../shared/types/budget-manual-review";
import type { ResolveInterruptedDirectorScene } from "../../shared/types/director-recovery";
import type {
  FcpxmlSrtFallbackInput,
  JianyingImportApplyInput,
} from "../../shared/types/jianying-roundtrip";
import type { ProjectExportOptions } from "../../shared/types/project-export-options";
import { estimateEpisodeFinOpsSandbox } from "../jobs/budget-finops-sandbox";
import { getProjectBudgetSummary } from "../jobs/budget-ledger";
import {
  confirmUnknownTextLedgerReview,
  listUnknownTextLedgerReviews,
} from "../jobs/budget-manual-review";
import {
  applyJianyingDraftDiff,
  exportFcpxmlSrtFallback,
  inspectJianyingDraftDiff,
} from "../media/jianying-roundtrip";
import { prepareJianyingClock } from "../media/jianying-clock";
import { detectJianyingDraftFormat } from "../media/jianying-format";
import { runEpisodeOverseasQc } from "../media/overseas-qc";
import {
  listInterruptedDirectorScenes,
  resolveInterruptedDirectorScene,
} from "../skills/director-interrupted-recovery";
import type { DirectorService } from "../skills/director-service";
import {
  getProjectExportOptions,
  saveProjectExportOptions,
} from "../storage/project-export-options";
import type { ProjectStore } from "../storage/project-store";
import { listShotFeedbackBundle, saveShotFeedback } from "../storage/shot-feedback";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";

export type V32IpcDeps = {
  projects: ProjectStore;
  director: DirectorService;
  assertAuthorized: (event: IpcMainInvokeEvent) => void;
};

export function registerV32IpcHandlers(deps: V32IpcDeps): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);

  handle(
    IPC_CHANNELS.LIST_INTERRUPTED_DIRECTOR_SCENES,
    (input: { projectId: string; episodeId: string }) =>
      listInterruptedDirectorScenes(
        deps.projects,
        input.projectId,
        input.episodeId,
        deps.director.isSceneRunActive(input.projectId, input.episodeId),
      ),
  );

  handle(
    IPC_CHANNELS.RESOLVE_INTERRUPTED_DIRECTOR_SCENE,
    (input: ResolveInterruptedDirectorScene) =>
      resolveInterruptedDirectorScene(
        deps.projects,
        input,
        deps.director.isSceneRunActive(input.projectId, input.episodeId),
      ),
  );

  handle(
    IPC_CHANNELS.LIST_UNKNOWN_TEXT_LEDGER,
    (input: { projectId: string }) => listUnknownTextLedgerReviews(deps.projects, input.projectId),
  );

  handle(
    IPC_CHANNELS.CONFIRM_UNKNOWN_TEXT_LEDGER,
    (input: ConfirmUnknownTextLedgerReview) => {
      confirmUnknownTextLedgerReview(deps.projects, input);
      const summary = deps.projects.withProjectDb(input.projectId, (db) =>
        getProjectBudgetSummary(db, input.projectId),
      );
      return {
        ok: true,
        message: "已登记核对凭证并完成账本结算",
        summary,
      };
    },
  );

  handle(
    IPC_CHANNELS.ESTIMATE_EPISODE_FINOPS_SANDBOX,
    (input: { projectId: string; episodeId: string }) =>
      deps.projects.withProjectDb(input.projectId, (db) =>
        estimateEpisodeFinOpsSandbox(db, input.projectId, input.episodeId),
      ),
  );

  handle(
    IPC_CHANNELS.INSPECT_JIANYING_DRAFT_DIFF,
    async (input: { projectId: string; episodeId: string; draftDir: string }) => {
      // Encrypted drafts have no readable timeline. Preserve the safe fallback even in a draft project.
      if (detectJianyingDraftFormat(input.draftDir).kind === "encrypted_v6_or_later") {
        const blocked = deps.projects.withProjectDb(input.projectId, (db, projectDir) =>
          inspectJianyingDraftDiff({ db, projectDir, projectId: input.projectId,
            episodeId: input.episodeId, draftDir: input.draftDir }));
        // If the directory changed between reads, never return a plaintext diff without a verified clock.
        if (blocked.encryptedDetected && !blocked.ok) return blocked;
      }
      const clock = await prepareJianyingClock(deps.projects, input);
      return deps.projects.withProjectDb(input.projectId, (db, dirPath) =>
        inspectJianyingDraftDiff({
          clock,
          db,
          projectDir: dirPath,
          projectId: input.projectId,
          episodeId: input.episodeId,
          draftDir: input.draftDir,
        }),
      );
    },
  );

  handle(IPC_CHANNELS.APPLY_JIANYING_DRAFT_DIFF, async (input: JianyingImportApplyInput) => {
    const clock = await prepareJianyingClock(deps.projects, input);
    const result = deps.projects.withProjectDb(input.projectId, (db, dirPath) =>
      applyJianyingDraftDiff({ db, projectDir: dirPath, input, clock }),
    );
    if (result.ok && !result.workspace) {
      return { ...result, workspace: deps.projects.openProject(input.projectId) };
    }
    return result;
  });

  handle(IPC_CHANNELS.EXPORT_FCPXML_SRT_FALLBACK, async (input: FcpxmlSrtFallbackInput) => {
    const clock = await prepareJianyingClock(deps.projects, input);
    return deps.projects.withProjectDb(input.projectId, (db, dirPath) =>
      exportFcpxmlSrtFallback({ db, projectDir: dirPath, input, clock }),
    );
  },
  );

  handle(
    IPC_CHANNELS.RUN_EPISODE_OVERSEAS_QC,
    (input: { projectId: string; episodeId: string }) =>
      deps.projects.withProjectDb(input.projectId, (db, dirPath) =>
        runEpisodeOverseasQc({
          db,
          projectDir: dirPath,
          projectId: input.projectId,
          episodeId: input.episodeId,
        }),
      ),
  );

  handle(IPC_CHANNELS.GET_PROJECT_EXPORT_OPTIONS, (input: { projectId: string }) =>
    getProjectExportOptions(deps.projects, input.projectId),
  );

  handle(
    IPC_CHANNELS.SAVE_PROJECT_EXPORT_OPTIONS,
    (input: { projectId: string; options: ProjectExportOptions; expectedRevision?: number }) => {
      const revision =
        typeof input.expectedRevision === "number"
          ? input.expectedRevision
          : getProjectExportOptions(deps.projects, input.projectId).revision;
      return saveProjectExportOptions(deps.projects, input.projectId, input.options, revision);
    },
  );

  handle(IPC_CHANNELS.LIST_EPISODE_SHOT_FEEDBACK, (projectId: string, episodeId: string) =>
    listEpisodeShotFeedback(deps.projects, projectId, episodeId));
  handle(IPC_CHANNELS.UPDATE_SHOT_FEEDBACK_STATUS, (input: { projectId: string; feedbackId: string; status: "open" | "resolved" }) =>
    updateShotFeedbackStatus(deps.projects, input.projectId, input.feedbackId, input.status));
  handle(
    IPC_CHANNELS.LIST_SHOT_FEEDBACK,
    (input: { projectId: string; shotId: string }) =>
      listShotFeedbackBundle(deps.projects, input.projectId, input.shotId),
  );

  handle(
    IPC_CHANNELS.SAVE_SHOT_FEEDBACK,
    async (input: { projectId: string; episodeId: string; shotId: string; note: string;
      annotations?: import("../../shared/types/shot-feedback").ShotFeedbackAnnotation[];
      anchor?: { episodeTimeSec: number; sourceTimeSec: number; expectedTakeId: string | null; expectedEpisodeDigest: string } }) => {
      if (input.annotations?.length && !input.anchor) throw new Error("画面标注需要已核实的时间锚点。");
      if (input.anchor && !deps.projects.openProject(input.projectId).shots.some(s =>
        s.id === input.shotId && s.episodeId === input.episodeId)) throw new Error("镜头不属于指定分集。");
      const saved = await saveShotFeedback(deps.projects, input.anchor ? {
        ...input.anchor, annotations: input.annotations, projectId: input.projectId, shotId: input.shotId, text: input.note,
      } : {
        projectId: input.projectId,
        episodeId: input.episodeId,
        shotId: input.shotId,
        note: input.note,
      });
      return { ok: true, id: saved.id };
    },
  );
}
