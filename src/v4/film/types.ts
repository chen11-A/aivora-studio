import type { ProjectScene } from "../core/types";

export interface ScriptSource {
  id: string;
  sha256: string;
  text: string;
}

export interface FilmEntity {
  id: string;
  kind: "character" | "location" | "prop";
  name: string;
}

export type ReferenceRole = "primary" | "face" | "full-body" | "side" | "environment" | "prop";
export type ShotCategory = "establishing" | "dialogue" | "action" | "reaction" | "multi-actor" | "prop" | "insert";

export interface FilmBeat {
  id: string;
  sceneId: string;
  kind: "action" | "dialogue";
  text: string;
  /** Manual production boundary. Keep this entire beat in its own shot. */
  separateShot?: boolean;
  /** UTF-16 offsets, half-open in the exact archived source. */
  sourceStart: number;
  sourceEnd: number;
  speakerId?: string;
  characterIds?: string[];
  props?: string[];
  stateBefore?: Record<string, string>;
  stateAfter?: Record<string, string>;
  cause?: string;
  consequence?: string;
  mustShowAction?: string;
  actionSource?: "derived" | "author";
  /** The author's action is valid only for this exact beat text. */
  actionForText?: string;
  lineApproval?: {
    scriptRevision: string; sourceStart: number; sourceEnd: number; original: string;
    speakerId: string; text: string; beatId: string;
  };
  /** An earlier source event may seed a separate memory, never the reverse. */
  recallAfter?: string;
  handoff?: {
    propId: string;
    before: Grip | null;
    after: Grip | null;
    event: "hold" | "take" | "leave" | "change-hand" | "transfer";
  };
  knowledge?: {
    characterId: string; fact: string; channel: "saw" | "heard" | "believes" | "retract";
  };
  reveal?: { show?: string; withhold?: string };
}
export type Grip = { holderId: string; hand: "left" | "right" | "both" };

export interface FilmOutline {
  id: string;
  scriptRevision: string;
  scenes: ProjectScene[];
  entities: FilmEntity[];
  beats: FilmBeat[];
}

export interface DirectorLine {
  beatId: string;
  speakerId: string;
  text: string;
}

export interface DirectorShot {
  id: string;
  sceneId: string;
  title: string;
  category?: ShotCategory;
  beatIds: string[];
  /** Planned lines, never evidence of audible performance. */
  lines: DirectorLine[];
  durationTick: number;
  referenceEntityIds: string[];
  /** Optional per-shot variant binding (entityId -> variantId) so costume/time-of-day changes affect only target shots. */
  variantOverrides?: Record<string, string>;
  continuityMode?: "same-camera" | "camera-switch" | "cross-scene";
  cameraIntent?: string;
}

/** Immutable offered reference metadata, not uploaded or consumed image evidence. */
export interface DirectorReferenceEvidence {
  candidateId: string;
  entityId: string;
  assetId: string;
  sha256: string;
  role: string;
  variantId?: string;
}
export type DirectorUnitReview = {
  preparedRequestId:string; compiledRequestId:string; responseId:string; payloadSha256:string;
  beatIds:string[]; referenceDigest:string; offeredReferenceCandidateIds:string[];
};
export type DirectorPlanReview = {
  /** Original structured candidate; human duration edits preserve its guidance, not its exact plan. */
  sourceProposalId: string;
  referenceDigest: string;
  references: DirectorReferenceEvidence[];
  shotReferences: { shotId: string; referenceCandidateIds: string[] }[];
  proposedExpansions: { beatId: string; kind: "establish-space" | "reaction" | "camera" | "performance"; description: string }[];
} & ({preparedRequestId:string;unitRequests?:never}|{preparedRequestId?:never;unitRequests:DirectorUnitReview[]});

export interface DirectorProposal {
  id: string;
  scriptRevision: string;
  outlineId: string;
  shots: DirectorShot[];
  /** Audio allocations are editing evidence only. They never change the spoken text. */
  guideFrames?: Record<string, number>;
  /** Optional planned guidance only; old/manual plans have no structured review. */
  review?: DirectorPlanReview;
}

export interface FilmVariant {
  id: string;
  entityId: string;
  name: string;
  description?: string;
  scriptRevision: string;
  outlineId: string;
}

export interface AssetCandidate {
  id: string;
  entityId: string;
  assetId: string;
  scriptRevision: string;
  outlineId: string;
  /** Reference purpose, e.g. primary / face / full-body / side / environment / prop. */
  role: string;
  variantId?: string;
}

export interface AssetAdoption {
  entityId: string;
  role: string;
  candidateId: string;
  variantId?: string;
}

export interface DirectorRevisionCard {
  id: string;
  templateVersion: "v1";
  shotId: string;
  observationRecordId?: string;
  category: "technical" | "semantic" | "consistency" | "seam" | "audio";
  issueSummary: string;
  actionInstruction: string;
  createdAt: string;
  evidence?: FindingLink;
  scope?: "performance" | "camera" | "sound" | "lettering" | "review";
  disposition?: "repair" | "reject";
  /** Written by the project mutation, never trusted from the editor. */
  context?: string;
  revoked?: boolean;
  techniqueId?: string;
  attempt?: number;
  protections?: string;
}

export interface FindingLink {
  findingIndex: number;
  recordId: string;
  evidenceDigest: string;
  basis: import("../observations/contracts").ObservationBasis;
  frameIds: string[];
  targetIndex: number;
}

export interface StudySegment {
  id: string; assetId: string; sha256: string; startTick: number; endTick: number;
  localOnly: true; rightsNote: string;
  marks: { tick: number; track: "action"|"camera"|"dialogue"|"sound"|"inference"|"manual-cut"; text: string }[];
  revoked?: boolean;
}
export interface DirectorTechnique {
  id: string; stage: "video"; version: number; title: string;
  applies: string; exclude: string; example: string; counterexample: string;
  evidence?: FindingLink; studyId?: string; context?: string; projectId?: string;
  digest?: string;
  revoked?: boolean;
}
export interface DirectorPreference {
  id: string; evidence: FindingLink;
  reason: "compared" | "only" | "budget" | "unseen";
  attribute: "action" | "pause" | "camera" | "lettering";
  watchedOrder: string[]; note: string; context?: string; revoked?: boolean;
}
export type DirectorDecision =
  | { kind: "withdraw"; target: "revision" | "technique" | "study" | "preference"; id: string }
  | { kind: "study"; segment: StudySegment }
  | { kind: "technique"; technique: DirectorTechnique }
  | { kind: "applyTechnique"; techniqueId: string; shotId: string; cardId: string;
      reviewedAgainst: string; instruction: string; createdAt: string }
  | { kind: "preference"; preference: DirectorPreference }
  | { kind: "compact"; proposalId: string; id: string };

export interface FilmState {
  writers?: { entries: import("../story/writer-session").WriterEntry[]; staging?: {draftId:string; reviewId:string; notes:string; notesSha256:string} };
  scriptRevision: string;
  scriptSources: ScriptSource[];
  outline?: FilmOutline;
  previousOutlines: FilmOutline[];
  proposals: DirectorProposal[];
  adoptedProposalId?: string;
  variants: FilmVariant[];
  candidates: AssetCandidate[];
  adoptions: AssetAdoption[];
  revisionCards?: DirectorRevisionCard[];
  techniques?: DirectorTechnique[];
  studies?: StudySegment[];
  preferences?: DirectorPreference[];
}

export type FilmCommand =
  | { type: "directorDecision"; decision: DirectorDecision }
  | { type: "addFilmVariant"; variant: FilmVariant }
  | { type: "setFilmOutline"; outline: FilmOutline }
  | { type: "addDirectorProposal"; proposal: DirectorProposal }
  | { type: "adoptDirectorProposal"; proposalId: string }
  | { type: "addAssetCandidate"; candidate: AssetCandidate }
  | { type: "adoptAssetCandidate"; candidateId: string }
  | { type: "addDirectorRevisionCard"; card: DirectorRevisionCard };
