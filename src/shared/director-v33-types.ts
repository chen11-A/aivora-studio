import { z } from "zod";
import type { DirectorShotField } from "./director-shot-diff";
import type { DialogueTurn } from "./types/domain";
import type { DirectorProposedShot } from "./types/jobs";
import type { RouteBinding } from "./types/provider";
import type { ActionPolishProposal } from "./types/story-pipeline";

export type DirectorProposedShotExtra = DirectorProposedShot & {
  dialogueTurns?: DialogueTurn[];
  creativeRationale?: string;
};

export const DirectorCharacterResolutionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("bind_existing"),
    targetAssetId: z.string().trim().min(1),
  }),
  z.object({
    action: z.literal("create_character"),
    provenance: z.string().trim().min(1).max(400),
    newName: z.string().trim().max(60).optional(),
  }),
  z.object({
    action: z.literal("reclassify"),
    targetKind: z.enum(["prop", "scene"]),
  }),
  z.object({
    action: z.literal("remove"),
  }),
]);
export type DirectorCharacterResolution = z.infer<typeof DirectorCharacterResolutionSchema>;

export type DirectorCharacterIssueKind =
  | "collides_with_non_character"
  | "duplicate_character_asset"
  | "missing_provenance"
  | "invalid_speaker_id";

export type DirectorCharacterDisambiguationIssue = {
  name: string;
  kind: DirectorCharacterIssueKind;
  reason: string;
  collidingAssets: Array<{ id: string; kind: "character" | "scene" | "prop"; name: string }>;
  availableCharacters: Array<{ id: string; name: string }>;
  referencedInShotCount: number;
  usedAsSpeaker: boolean;
};

export type DirectorFieldConflictItem = {
  key: string;
  shotId: string;
  shotTitle: string;
  field: DirectorShotField;
  fieldLabel: string;
  baseline: unknown;
  current: unknown;
  proposed: unknown;
  baselineDisplay: string;
  currentDisplay: string;
  proposedDisplay: string;
  conflict: boolean;
};

export type DirectorMergeInspection = {
  dependencyChanged: boolean;
  hasTrustedBaseline: boolean;
  mergeError: string | null;
  conflicts: DirectorFieldConflictItem[];
  preservedAuthorEdits: DirectorFieldConflictItem[];
};

export type DirectorNormalizationItem = {
  flatShotIndex: number;
  sceneTitle: string;
  shotTitle: string;
  fieldLabel: string;
  originalValue: string;
  replacementValue: string;
  reason: string;
  raw: string;
};

export type DirectorDialogueApprovalStatus =
  | "valid"
  | "invalidated"
  | "needs_approval"
  | "wrong_speaker"
  | "repeated_verified";

export type DirectorDialogueApprovalStatusItem = {
  shotIndex: number;
  shotId: string | null;
  shotTitle: string;
  paragraphIndex: number | null;
  status: DirectorDialogueApprovalStatus;
  message: string;
  reason?: string;
  approvedAt?: string | null;
  isCrossShotSplit?: boolean;
  isRepeatedDialogue?: boolean;
};

export type DirectorDialogueInspection = {
  hasWrongSpeaker: boolean;
  hasAdaptationsNeedingApproval: boolean;
  hasInvalidatedApprovals: boolean;
  items: DirectorDialogueApprovalStatusItem[];
};

export const DirectorRequestRecordSchema = z.object({
  range: z.string(), systemPrompt: z.string(), userPrompt: z.string(),
  rawReply: z.string(), reused: z.boolean(), ledgerId: z.string().optional(),
  handoff: z.boolean().optional(),
  template: z.object({
    id: z.string(), version: z.string(), sha256: z.string(), name: z.string(),
  }).nullable(),
});
export type DirectorRequestRecord = z.infer<typeof DirectorRequestRecordSchema>;

export type DirectorProposalInspectionResult = {
  requests?: DirectorRequestRecord[];
  ok: boolean;
  scriptChanged: boolean;
  merge: DirectorMergeInspection;
  normalizations: DirectorNormalizationItem[];
  characterIssues: DirectorCharacterDisambiguationIssue[];
  characterValidationPassed: boolean;
  characterValidationError: string | null;
  dialogueStatus: DirectorDialogueInspection;
  message: string;
};

export type DirectorUndoArchiveSummary = {
  id: string;
  undoToken: string;
  sourceStatus: string;
  reason: string;
  migratedAt: string;
  sceneCount: number;
  shotCount: number;
  takeCount: number;
};

export type DirectorUndoRecordStatus = {
  status: "none" | "restorable" | "legacy_unverified" | "missing_snapshot" | "migrated_readonly";
  undoToken: string | null;
  canUndo: boolean;
  canMigrateToReadOnly: boolean;
  message: string;
  readonlyArchive?: DirectorUndoArchiveSummary | null;
};

export type RepairSheetEvidence = {
  takeId: string;
  versionNumber: number;
  mediaSha256: string;
  sheetSha256: string;
  timesSec: number[];
  columns: number;
};

export type PrepareRepairSheetRequest = Pick<DirectorShotAssistantRequest,
  "projectId" | "shotId" | "feedbackId" | "approvedContext" | "approvedRoute" | "approvedConnection"> & { candidateTakeId: string };

export type RepairSheetPreview =
  | { ok: true; previewId: string; evidence: RepairSheetEvidence; imageUrl: string }
  | { ok: false; message: string };

export type DirectorShotAssistantTurn = {
  canUndo?: boolean;
  adoptedCandidateId?: string;
  id: string;
  projectId: string;
  shotId: string;
  parentId: string | null;
  feedbackId: string | null;
  question: string;
  approvedContext: string;
  attachedFrame?: { takeId: string; mediaSha256: string; versionNumber: number };
  retainedBeatCount?: number;
  attachedRepairSheet?: RepairSheetEvidence;
  approvedConnection: string;
  approvedRoute: RouteBinding;
  answer: string;
  proposal: (ActionPolishProposal & { feedbackTurnId?: string }) | null;
  rawResponse: string;
  ledgerId: string | null;
  costStatus: "unknown";
  createdAt: string;
  acceptedAt: string | null;
};

export type DirectorShotAssistantAttempt = {
  id: string;
  projectId: string;
  shotId: string;
  status: string;
  turnId: string | null;
  createdAt: string;
  updatedAt: string;
  request: {
    feedback: string;
    approvedConnection: string;
    approvedRoute: RouteBinding;
  };
};

export type DirectorShotAssistantRequest = {
  candidateTakeId?: string;
  lockBeforeLastTwo?: true;
  attachRepairSheet?: Omit<RepairSheetEvidence, "timesSec" | "columns"> & { previewId: string; approved: true };
  projectId: string;
  shotId: string;
  feedback: string;
  feedbackId?: string | null;
  parentId?: string | null;
  approvedHistory?: string;
  approvedContext: string;
  approvedConnection: string;
  approvedRoute: RouteBinding;
  /** Optional explicit user consent to send a single local PNG/JPEG still frame to ChatGPT vision. */
  attachStillFrame?: {
    takeId: string;
    mediaSha256: string;
  } | null;
};

export type DirectorShotAssistantReply = {
  ok: boolean;
  answer?: string;
  proposal?: ActionPolishProposal & { feedbackTurnId?: string };
  turnId?: string;
  ledgerId?: string;
  message: string;
};
