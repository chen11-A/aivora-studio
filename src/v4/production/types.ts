import type { ProjectAsset } from "../core/types";
import type { SubtitleDocument } from "../subtitles";
import type { OverlayDocument } from "../overlay/domain";
import type { StageGuideOptions, StageGuideRange } from "../stage-export";

export interface ShotBasis {
  shotId: string;
  scriptRevision: string;
  outlineId: string;
  proposalId: string;
  referenceCandidateIds: string[];
}
export interface ShotGroupLink {
  id: string;
  sourceSha256: string;
  /** Manual or auto-detected+human-reviewed cut positions are reviewed intent, not verified beat semantics. */
  boundarySource: "manual" | "auto-detected-reviewed";
}
export interface ShotTake extends ShotBasis {
  group?: ShotGroupLink;
  id: string;
  assetId: string;
  sourceInTick: number;
  sourceOutTick: number;
  /** A returned stale/cancelled local generation is kept for review, but cannot be adopted. */
  staleReason?: string;
  stageGuide?: { basisSha256:string; range:StageGuideRange; options:StageGuideOptions };
}
export interface TakeSelection {
  shotId: string;
  takeId?: string;
  locked: boolean;
}
export interface ShotJobRequest extends ShotBasis { id: string }
export type ShotJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "unknown";
export interface ProductionJob extends ShotJobRequest {
  status: ShotJobStatus;
  /** Opaque prepared request ID in app-global provider ledger, not an asserted billing result. */
  providerReceiptId?: string;
  takeId?: string;
  error?: string;
}
export interface EpisodeOverlay {
  episodeId: string;
  timelineBasis: string;
  document: OverlayDocument;
}
export interface ProductionState<Timeline> {
  activeEpisodeId?: string;
  /** Only inactive episode timelines are stored here; current episode uses ProjectContent.timeline. */
  episodeTimelines: { episodeId: string; timeline: Timeline }[];
  takes: ShotTake[];
  takeSelections: TakeSelection[];
  jobs: ProductionJob[];
  subtitleDocuments: { episodeId: string; document: SubtitleDocument }[];
  episodeOverlays: EpisodeOverlay[];
}
export type ProductionCommand<Timeline> =
  | import("../film/room-cut").RoomCutCommand
  | { type: "selectEpisode"; episodeId: string; initialTimeline?: Timeline }
  | { type: "setEpisodeSubtitles"; episodeId: string; document: SubtitleDocument }
  | { type: "setEpisodeOverlay"; episodeId: string; document: OverlayDocument; timelineBasis: string }
  | { type: "addShotTake"; take: ShotTake }
  | { type: "registerShotGroup"; groupId: string; sourceSha256: string; takes: ShotTake[]; boundarySource?: "manual" | "auto-detected-reviewed" }
  | { type: "adoptShotTake"; takeId: string; createTake?: ShotTake; timeline?: Timeline; subtitleReanchorReviewed?: true; fixedWindow?: true; windowEdit?: import("../timeline").WindowEdit }
  | { type: "setShotLock"; shotId: string; locked: boolean }
  | { type: "queueShotJobs"; jobs: ShotJobRequest[]; controlAssets?: ProjectAsset[] }
  | { type: "markShotJobRunning"; jobId: string; providerReceiptId?: string }
  | { type: "finishShotJob"; jobId: string; outcome: Exclude<ShotJobStatus, "queued" | "running">;
      take?: ShotTake; asset?: ProjectAsset; error?: string; providerReceiptId?: string };
