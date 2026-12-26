import type {
  DirectorCharacterResolution,
  DirectorProposalInspectionResult,
  DirectorShotAssistantAttempt,
  DirectorShotAssistantReply,
  DirectorShotAssistantRequest,
  DirectorShotAssistantTurn,
  DirectorUndoRecordStatus,
  PrepareRepairSheetRequest,
  RepairSheetPreview,
} from "../director-v33-types";
import type { ProjectWorkspace } from "./domain";
import type { DirectorProposal } from "./jobs";

/**
 * v3.3 Director area IPC contract (owned exclusively by the director worktree).
 * Add channels to V33_DIRECTOR_IPC_CHANNELS, methods to V33DirectorDesktopApi, and the
 * method -> channel mapping to V33_DIRECTOR_INVOKE_SPEC. All three are spread into the
 * central contract automatically (ipc-contract.ts / ipc-bridge-spec.ts).
 */
export const V33_DIRECTOR_IPC_CHANNELS = {
  REFERENCE_STUDY: "aivora:v33:director:reference-study",
  INSPECT_PROPOSAL: "aivora:v33:director:inspect-proposal",
  APPLY_PROPOSAL: "aivora:v33:director:apply-proposal",
  INSPECT_UNDO_STATUS: "aivora:v33:director:inspect-undo-status",
  MIGRATE_LEGACY_UNDO: "aivora:v33:director:migrate-legacy-undo",
  ASK_SHOT_ASSISTANT: "aivora:v33:director:ask-shot-assistant",
  PREPARE_REPAIR_SHEET: "aivora:v33:director:prepare-repair-sheet",
  LIST_SHOT_ASSISTANT_TURNS: "aivora:v33:director:list-shot-assistant-turns",
  ACCEPT_SHOT_ASSISTANT_PROPOSAL: "aivora:v33:director:accept-shot-assistant-proposal",
  LIST_SHOT_ASSISTANT_ATTEMPTS: "aivora:v33:director:list-shot-assistant-attempts",
  ACK_SHOT_ASSISTANT_NO_CHARGE: "aivora:v33:director:ack-shot-assistant-no-charge",
} as const;

export interface V33DirectorDesktopApi {
  referenceStudy: (input: import("../reference-study").StudyRequest) => Promise<import("../reference-study").StudyResult>;
  directorInspectProposal: (input: {
    projectId: string;
    episodeId: string;
    proposal: DirectorProposal;
    characterResolutions?: Record<string, DirectorCharacterResolution>;
  }) => Promise<DirectorProposalInspectionResult>;
  directorApplyProposalV33: (input: {
    projectId: string;
    episodeId: string;
    proposal: DirectorProposal;
    allowIncompleteEnding?: boolean;
    allowDialogueAdaptation?: boolean;
    allowNormalizations?: boolean;
    shotFieldChoices?: Record<string, "keep" | "proposal">;
    characterResolutions?: Record<string, DirectorCharacterResolution>;
  }) => Promise<{
    ok: boolean;
    alreadyApplied?: boolean;
    stale?: boolean;
    workspace?: ProjectWorkspace;
    undoToken?: string;
    archivedTakesCount?: number;
    message: string;
  }>;
  directorInspectUndoStatusV33: (input: {
    projectId: string;
    episodeId: string;
  }) => Promise<DirectorUndoRecordStatus>;
  directorMigrateLegacyUndoV33: (input: {
    projectId: string;
    episodeId: string;
    undoToken?: string | null;
  }) => Promise<{
    ok: boolean;
    status: DirectorUndoRecordStatus;
    message: string;
  }>;
  directorPrepareRepairSheetV33: (input: PrepareRepairSheetRequest) => Promise<RepairSheetPreview>;
  directorAskShotAssistantV33: (
    input: DirectorShotAssistantRequest,
  ) => Promise<DirectorShotAssistantReply>;
  directorListShotAssistantTurnsV33: (input: {
    projectId: string;
    shotId: string;
  }) => Promise<DirectorShotAssistantTurn[]>;
  directorAcceptShotAssistantProposalV33: (input: {
    projectId: string;
    shotId: string;
    turnId: string;
    operation?: "compare" | "adopt" | "undo" | "preview_candidate";
    /** Preview only. No proposal, no adoption token, no database mutation. */
    episodeId?: string;
    expectedTimeline?: string;
    candidateId?: string;
    previewToken?: string;
  }) => Promise<{
    ok: boolean;
    preview?: import("./seam-continuation-ipc").PreviewSeamCandidateResult;
    previewToken?: string;
    workspace?: ProjectWorkspace;
    message: string;
  }>;
  directorListShotAssistantAttemptsV33: (input: {
    projectId: string;
    shotId: string;
  }) => Promise<DirectorShotAssistantAttempt[]>;
  directorAckShotAssistantNoChargeV33: (input: {
    projectId: string;
    shotId: string;
    attemptId: string;
  }) => Promise<{ ok: boolean; message: string }>;
}

export const V33_DIRECTOR_INVOKE_SPEC: {
  [K in keyof V33DirectorDesktopApi]: (typeof V33_DIRECTOR_IPC_CHANNELS)[keyof typeof V33_DIRECTOR_IPC_CHANNELS];
} = {
  referenceStudy: V33_DIRECTOR_IPC_CHANNELS.REFERENCE_STUDY,
  directorInspectProposal: V33_DIRECTOR_IPC_CHANNELS.INSPECT_PROPOSAL,
  directorApplyProposalV33: V33_DIRECTOR_IPC_CHANNELS.APPLY_PROPOSAL,
  directorInspectUndoStatusV33: V33_DIRECTOR_IPC_CHANNELS.INSPECT_UNDO_STATUS,
  directorMigrateLegacyUndoV33: V33_DIRECTOR_IPC_CHANNELS.MIGRATE_LEGACY_UNDO,
  directorAskShotAssistantV33: V33_DIRECTOR_IPC_CHANNELS.ASK_SHOT_ASSISTANT,
  directorPrepareRepairSheetV33: V33_DIRECTOR_IPC_CHANNELS.PREPARE_REPAIR_SHEET,
  directorListShotAssistantTurnsV33: V33_DIRECTOR_IPC_CHANNELS.LIST_SHOT_ASSISTANT_TURNS,
  directorAcceptShotAssistantProposalV33: V33_DIRECTOR_IPC_CHANNELS.ACCEPT_SHOT_ASSISTANT_PROPOSAL,
  directorListShotAssistantAttemptsV33: V33_DIRECTOR_IPC_CHANNELS.LIST_SHOT_ASSISTANT_ATTEMPTS,
  directorAckShotAssistantNoChargeV33: V33_DIRECTOR_IPC_CHANNELS.ACK_SHOT_ASSISTANT_NO_CHARGE,
};
