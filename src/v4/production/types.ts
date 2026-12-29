import type { ProjectAsset } from "../core/types";
import type { SubtitleDocument } from "../subtitles";

export interface ShotBasis {
  shotId: string;
  scriptRevision: string;
  outlineId: string;
  proposalId: string;
  referenceCandidateIds: string[];
}
export interface ShotTake extends ShotBasis {
  id: string;
  assetId: string;
  sourceInTick: number;
  sourceOutTick: number;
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
export interface ProductionState<Timeline> {
  activeEpisodeId?: string;
  /** Only inactive episode timelines are stored here; current episode uses ProjectContent.timeline. */
  episodeTimelines: { episodeId: string; timeline: Timeline }[];
  takes: ShotTake[];
  takeSelections: TakeSelection[];
  jobs: ProductionJob[];
  subtitleDocuments: { episodeId: string; document: SubtitleDocument }[];
}
export type ProductionCommand<Timeline> =
  | { type: "selectEpisode"; episodeId: string; initialTimeline?: Timeline }
  | { type: "setEpisodeSubtitles"; episodeId: string; document: SubtitleDocument }
  | { type: "addShotTake"; take: ShotTake }
  | { type: "adoptShotTake"; takeId: string; timeline?: Timeline }
  | { type: "setShotLock"; shotId: string; locked: boolean }
  | { type: "queueShotJobs"; jobs: ShotJobRequest[] }
  | { type: "markShotJobRunning"; jobId: string; providerReceiptId?: string }
  | { type: "finishShotJob"; jobId: string; outcome: Exclude<ShotJobStatus, "queued" | "running">;
      take?: ShotTake; asset?: ProjectAsset; error?: string; providerReceiptId?: string };
