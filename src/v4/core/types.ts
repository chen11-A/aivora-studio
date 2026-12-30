import type { ProductionCommand, ProductionState } from "../production/types";
import type { StageCommand, StageState } from "../stage/types";
import type { AssetCandidate, FilmCommand, FilmState } from "../film/types";

/** Pure v4 project contracts. These records are structured-clone / JSON data, not DB handles. */
export interface ProjectRecord {
  id: string;
  title: string;
  scriptText: string;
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
  | FilmCommand
  | StageCommand
  | ProductionCommand<Timeline>
  | { type: "renameProject"; title: string }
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
