import type { ProductionCommand, ProductionState } from "../production/types";
import type { StageCommand, StageState } from "../stage/types";
import type { AssetCandidate, FilmCommand, FilmState } from "../film/types";

/** Pure v4 project contracts. These records are structured-clone / JSON data, not DB handles. */
export interface ProjectIntent {
  aspectRatio: "16:9" | "9:16";
  primaryLanguage: string;
  visualStyle: string;
  targetDurationSec?: number;
  seriesMode: boolean;
  seriesFacts: string[];
}

export interface CharacterVoiceProfile {
  entityId: string;
  voiceName: string;
  stylePrompt: string;
  audioOwnership: "native_mix" | "external_dry_dialogue" | "multi_stem";
}

export interface ProjectRecord {
  id: string;
  title: string;
  scriptText: string;
  intent?: ProjectIntent;
  characterVoices?: CharacterVoiceProfile[];
}

export interface ProjectEpisode {
  id: string;
  title: string;
}

export interface ProjectScene {
  id: string;
  episodeId: string;
  title: string;
  locationId?: string;
}

export interface ProjectShot {
  id: string;
  sceneId: string;
  title: string;
}

export interface VfrProvenance {
  kind: "vfr-cfr";
  originalRelativePath: string;
  originalSha256: string;
  manifestRelativePath: string;
  manifestSha256: string;
}

export interface CrossProjectAssetProvenance {
  kind: "shared-asset";
  originProjectId: string;
  originProjectTitle: string;
  originRevision: number;
  rightsNote: string;
  exportedAt: string;
}

export interface ProjectAsset {
  id: string;
  kind: "video" | "audio" | "image";
  name: string;
  relativePath: string;
  sha256: string;
  byteLength: number;
  /** Measured source duration in the timeline's canonical time unit when applicable. */
  durationTick?: number;
  /** Immutable verified source package for an explicitly normalized work copy. */
  provenance?: VfrProvenance;
  sharedProvenance?: CrossProjectAssetProvenance;
}

export interface ProjectContent<Timeline> {
  project: ProjectRecord;
  episodes: ProjectEpisode[];
  scenes: ProjectScene[];
  shots: ProjectShot[];
  assets: ProjectAsset[];
  timeline: Timeline;
  film: FilmState;
  stage: StageState;
  production: ProductionState<Timeline>;
}

export interface ProjectSnapshot<Timeline> extends ProjectContent<Timeline> {
  schemaVersion: 1;
  /** Monotonic, including undo and redo. It is not the history cursor. */
  revision: number;
  canUndo: boolean;
  canRedo: boolean;
}

export interface ProjectInput<Timeline> {
  title: string;
  timeline: Timeline;
  projectId?: string;
  scriptText?: string;
  intent?: ProjectIntent;
  episodes?: ProjectEpisode[];
  scenes?: ProjectScene[];
  shots?: ProjectShot[];
  assets?: ProjectAsset[];
}

/** One synchronous, pure validator supplied by the timeline domain at the application boundary. */
export type TimelineValidator<Timeline> = (
  timeline: Timeline,
  assets: readonly ProjectAsset[],
) => unknown;

export type ProjectCommand<Timeline> =
  | import("../story/quote-repair").QuoteRepair
  | import("../story/writer-session").AdoptWriterDraft
  | {type:"recordWriterResult";entry:import("../story/writer-session").WriterEntry}
  | FilmCommand
  | StageCommand
  | ProductionCommand<Timeline>
  | { type: "renameProject"; title: string }
  | { type: "setProjectIntent"; intent: ProjectIntent; timeline?: Timeline }
  | { type: "setCharacterVoice"; profile: CharacterVoiceProfile }
  | { type: "reorderProjectShots"; shotIds: string[]; sceneAssignments?: Record<string, string> }
  | { type: "editScript"; scriptText: string }
  | { type: "addEpisode"; episode: ProjectEpisode }
  | { type: "addScene"; scene: ProjectScene }
  | { type: "removeEmptyScene"; sceneId:string }
  | { type: "addShot"; shot: ProjectShot }
  | { type: "addAsset"; asset: ProjectAsset }
  | { type: "addAssets"; assets: ProjectAsset[] }
  | { type: "addImportedAssetCandidate"; asset: ProjectAsset; candidate: AssetCandidate }
  | { type: "replaceTimeline"; timeline: Timeline };

export interface ProjectCommandRequest<Timeline> {
  expectedRevision: number;
  /** Unique per user intent; retransmit exactly the same request after a lost response. */
  operationId: string;
  command: ProjectCommand<Timeline>;
}

export interface AssetVerificationIssue {
  assetId: string;
  message: string;
}
