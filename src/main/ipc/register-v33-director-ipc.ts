import type {
  DirectorCharacterResolution,
  DirectorShotAssistantRequest,
} from "../../shared/director-v33-types";
import type { DirectorProposal } from "../../shared/types/jobs";
import { V33_DIRECTOR_IPC_CHANNELS } from "../../shared/types/v33-director-ipc";
import {
  acknowledgeDirectorShotAssistantNoCharge,
  listDirectorShotAssistantAttempts,
  listDirectorShotAssistantTurns,
} from "../skills/director-feedback-assist";
import { runFeedbackCommand } from "../skills/feedback-candidate";
import { prepareRepairSheet } from "../skills/director-repair-sheet";
import { createReferenceStudyHandler } from "./reference-study";
import { createAuthorizedIpcRegistrar } from "./ipc-helpers";
import type { V33IpcDeps } from "./v33-ipc-deps";

/** Registers v3.3 Director area ipcMain handlers via createAuthorizedIpcRegistrar(deps.assertAuthorized). */
export function registerV33DirectorIpcHandlers(deps: V33IpcDeps): void {
  const handle = createAuthorizedIpcRegistrar(deps.assertAuthorized);
  handle(V33_DIRECTOR_IPC_CHANNELS.REFERENCE_STUDY, createReferenceStudyHandler(deps));

  handle(
    V33_DIRECTOR_IPC_CHANNELS.INSPECT_PROPOSAL,
    (input: {
      projectId: string;
      episodeId: string;
      proposal: DirectorProposal;
      characterResolutions?: Record<string, DirectorCharacterResolution>;
    }) => deps.director.inspectProposal(input),
  );

  handle(
    V33_DIRECTOR_IPC_CHANNELS.APPLY_PROPOSAL,
    (input: {
      projectId: string;
      episodeId: string;
      proposal: DirectorProposal;
      allowIncompleteEnding?: boolean;
      allowDialogueAdaptation?: boolean;
      allowNormalizations?: boolean;
      shotFieldChoices?: Record<string, "keep" | "proposal">;
      characterResolutions?: Record<string, DirectorCharacterResolution>;
    }) => deps.director.applyProposal(input),
  );

  handle(
    V33_DIRECTOR_IPC_CHANNELS.INSPECT_UNDO_STATUS,
    (input: { projectId: string; episodeId: string }) =>
      deps.director.inspectUndoStatus(input.projectId, input.episodeId),
  );

  handle(
    V33_DIRECTOR_IPC_CHANNELS.MIGRATE_LEGACY_UNDO,
    (input: { projectId: string; episodeId: string; undoToken?: string | null }) =>
      deps.director.migrateLegacyUndo(input),
  );

  handle(
    V33_DIRECTOR_IPC_CHANNELS.PREPARE_REPAIR_SHEET,
    (input: Parameters<typeof prepareRepairSheet>[0]) => prepareRepairSheet(input, deps),
  );

  handle(
    V33_DIRECTOR_IPC_CHANNELS.ASK_SHOT_ASSISTANT,
    (input: DirectorShotAssistantRequest) => deps.director.runShotFeedbackAssist(input),
  );

  handle(
    V33_DIRECTOR_IPC_CHANNELS.LIST_SHOT_ASSISTANT_TURNS,
    (input: { projectId: string; shotId: string }) =>
      listDirectorShotAssistantTurns(deps.projects, input.projectId, input.shotId),
  );

  handle(
    V33_DIRECTOR_IPC_CHANNELS.ACCEPT_SHOT_ASSISTANT_PROPOSAL,
    (input: Parameters<typeof runFeedbackCommand>[1]) => runFeedbackCommand(deps.projects, input),
  );

  handle(
    V33_DIRECTOR_IPC_CHANNELS.LIST_SHOT_ASSISTANT_ATTEMPTS,
    (input: { projectId: string; shotId: string }) =>
      listDirectorShotAssistantAttempts(deps.projects, input.projectId, input.shotId),
  );

  handle(
    V33_DIRECTOR_IPC_CHANNELS.ACK_SHOT_ASSISTANT_NO_CHARGE,
    (input: { projectId: string; shotId: string; attemptId: string }) =>
      acknowledgeDirectorShotAssistantNoCharge(deps.projects, input),
  );
}
