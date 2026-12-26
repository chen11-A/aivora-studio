import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { ShotFeedbackInput, ShotFeedbackStatus } from "../../shared/types/shot-feedback";
import type { ProjectStore } from "../storage/project-store";
import { listEpisodeShotFeedback, listShotFeedback, saveShotFeedback, updateShotFeedbackStatus } from "../storage/shot-feedback";
import { acceptShotFeedbackAiTurn, listShotFeedbackAiTurns } from "../storage/shot-feedback-ai";
import { acknowledgeFeedbackAttemptNoCharge, listFeedbackAttempts } from "../storage/shot-feedback-ai-attempts";
import type { AuthorizedIpcRegistrar } from "./ipc-helpers";
import { applyAstraLocalCut, listAstraLocalChanges, runAstraLocalTool, undoAstraLocalCut } from "../skills/astra-local-tools";
import type { AstraLocalToolRequest } from "../../shared/types/astra-local-tools";
export function registerShotFeedbackIpc(handle: AuthorizedIpcRegistrar, projects: ProjectStore, onMutated?: (projectId: string) => void): void {
  handle(IPC_CHANNELS.SAVE_SHOT_FEEDBACK, (input: ShotFeedbackInput) => saveShotFeedback(projects, input));
  handle(IPC_CHANNELS.LIST_SHOT_FEEDBACK, (projectId: string, shotId: string) => listShotFeedback(projects, projectId, shotId));
  handle(IPC_CHANNELS.LIST_EPISODE_SHOT_FEEDBACK, (projectId: string, episodeId: string) => listEpisodeShotFeedback(projects, projectId, episodeId));
  handle(IPC_CHANNELS.UPDATE_SHOT_FEEDBACK_STATUS, (input: { projectId: string; feedbackId: string; status: ShotFeedbackStatus }) => updateShotFeedbackStatus(projects, input.projectId, input.feedbackId, input.status));
  handle(IPC_CHANNELS.LIST_SHOT_FEEDBACK_AI, (projectId: string, shotId: string) => listShotFeedbackAiTurns(projects, projectId, shotId));
  handle(IPC_CHANNELS.ACCEPT_SHOT_FEEDBACK_AI, (input: { projectId: string; shotId: string; turnId: string }) => acceptShotFeedbackAiTurn(projects, input));
  handle(IPC_CHANNELS.LIST_SHOT_FEEDBACK_AI_ATTEMPTS, (projectId: string, shotId: string) => listFeedbackAttempts(projects, projectId, shotId));
  handle(IPC_CHANNELS.ACK_SHOT_FEEDBACK_AI_NO_CHARGE, (input: { projectId: string; shotId: string; attemptId: string }) => acknowledgeFeedbackAttemptNoCharge(projects, input));
  handle(IPC_CHANNELS.RUN_ASTRA_LOCAL_TOOL, (input: AstraLocalToolRequest) => runAstraLocalTool(projects, input));
  handle(IPC_CHANNELS.APPLY_ASTRA_LOCAL_CUT, (input: { projectId: string; shotId: string; turnId: string; approvalId: string }) => { const changeId = applyAstraLocalCut(projects, input); onMutated?.(input.projectId); return { changeId, workspace: projects.openProject(input.projectId) }; });
  handle(IPC_CHANNELS.UNDO_ASTRA_LOCAL_CUT, (input: { projectId: string; turnId: string; changeId: string }) => { undoAstraLocalCut(projects, input); onMutated?.(input.projectId); return projects.openProject(input.projectId); });
  handle(IPC_CHANNELS.LIST_ASTRA_LOCAL_CHANGES, (input: { projectId: string; turnId: string }) => listAstraLocalChanges(projects, input));
}
