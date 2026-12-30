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

export interface FilmBeat {
  id: string;
  sceneId: string;
  kind: "action" | "dialogue";
  text: string;
  /** UTF-16 offsets, half-open in the exact archived source. */
  sourceStart: number;
  sourceEnd: number;
  speakerId?: string;
  characterIds?: string[];
  props?: string[];
  stateBefore?: Record<string, string>;
  stateAfter?: Record<string, string>;
}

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
  beatIds: string[];
  /** Planned lines, never evidence of audible performance. */
  lines: DirectorLine[];
  durationTick: number;
  referenceEntityIds: string[];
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
  /** Reference purpose, e.g. face / full-body / environment / prop. */
  role: string;
  variantId?: string;
}

export interface AssetAdoption {
  entityId: string;
  role: string;
  candidateId: string;
  variantId?: string;
}

export interface FilmState {
  scriptRevision: string;
  scriptSources: ScriptSource[];
  outline?: FilmOutline;
  previousOutlines: FilmOutline[];
  proposals: DirectorProposal[];
  adoptedProposalId?: string;
  variants: FilmVariant[];
  candidates: AssetCandidate[];
  adoptions: AssetAdoption[];
}

export type FilmCommand =
  | { type: "addFilmVariant"; variant: FilmVariant }
  | { type: "setFilmOutline"; outline: FilmOutline }
  | { type: "addDirectorProposal"; proposal: DirectorProposal }
  | { type: "adoptDirectorProposal"; proposalId: string }
  | { type: "addAssetCandidate"; candidate: AssetCandidate }
  | { type: "adoptAssetCandidate"; candidateId: string };
