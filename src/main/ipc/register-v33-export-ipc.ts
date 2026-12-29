import type { AuxiliaryActionInput } from "../../shared/types/auxiliary-approval";
import {
  V33_EXPORT_IPC_CHANNELS,
  type InspectShotVisualsV33Input,
  type TranslateEpisodeSubtitlesV33Input,
} from "../../shared/types/v33-export-ipc";
import { prepareAuxiliaryAction } from "../jobs/auxiliary-approval";
import { readShotReviewFrames } from "../media/shot-review-frames";
import { confirmTimedVisualReviewInDb } from "../media/export-visual-review-gate";
import { translateEpisodeSubtitlesForDubbing } from "../media/subtitle-translate-service";
import { inspectShotVisuals, readShotVisualReviewStatus } from "../media/visual-review-service";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";
import type { V33IpcDeps } from "./v33-ipc-deps";

/** Registers v3.3 Export area ipcMain handlers via createAuthorizedIpcRegistrar(deps.assertAuthorized). */
export function registerV33ExportIpcHandlers(deps: V33IpcDeps): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);
  handle(V33_EXPORT_IPC_CHANNELS.READ_SHOT_REVIEW_FRAMES,
    (input: import("../../shared/types/shot-review-frames").ShotFrameRequest) => readShotReviewFrames(deps, input));
  const fetcher = deps.fetcher ?? fetch;

  handle(
    V33_EXPORT_IPC_CHANNELS.PREPARE_AUXILIARY_ACTION,
    async (input: AuxiliaryActionInput) => {
      try {
        const preview = await prepareAuxiliaryAction(deps.projects, deps.globalConfig, input);
        return { ok: true as const, preview };
      } catch (err) {
        return {
          ok: false as const,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
  );

  handle(
    V33_EXPORT_IPC_CHANNELS.TRANSLATE_EPISODE_SUBTITLES_V33,
    (input: TranslateEpisodeSubtitlesV33Input) => {
      const ws = deps.projects.openProject(input.projectId);
      return translateEpisodeSubtitlesForDubbing({
        workspace: ws,
        episodeId: input.episodeId,
        targetLang: input.targetLang,
        glossary: input.glossary,
        shotIds: input.shotIds,
        cueIds: input.cueIds,
        approvalId: input.approvalId,
        globalConfig: deps.globalConfig,
        projects: deps.projects,
        fetcher,
      });
    },
  );

  handle(
    V33_EXPORT_IPC_CHANNELS.INSPECT_SHOT_VISUALS_V33,
    (input: InspectShotVisualsV33Input) =>
      inspectShotVisuals({
        projects: deps.projects,
        globalConfig: deps.globalConfig,
        oauth: deps.oauth,
        fetcher,
        projectId: input.projectId,
        shotId: input.shotId,
        forceRefresh: input.forceRefresh,
        observationOnly: input.observationOnly,
        approvalId: input.approvalId,
      }),
  );

  handle(
    V33_EXPORT_IPC_CHANNELS.GET_SHOT_VISUAL_REVIEW,
    (input: { projectId: string; shotId: string }) =>
      readShotVisualReviewStatus(
        deps.projects,
        input.projectId,
        input.shotId,
        deps.globalConfig.getSnapshot(),
      ),
  );

  handle(
    V33_EXPORT_IPC_CHANNELS.CONFIRM_TIMED_VISUAL_REVIEW,
    (input: Parameters<import("../../shared/types/v33-export-ipc").V33ExportDesktopApi["confirmTimedVisualReview"]>[0]) => {
      const ws = deps.projects.openProject(input.projectId);
      return deps.projects.withProjectDb(input.projectId, (db) =>
        confirmTimedVisualReviewInDb(db, ws, input.shotId, input.eventKey, input.expected),
      );
    },
  );
}
