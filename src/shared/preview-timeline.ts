import { deterministicDigestHex } from "./studio-truth";
import type { ProjectWorkspace, Shot } from "./types/domain";

/** Plain IPC data projected from the export planner, never a second duration planner. */
export type PreviewTimelineWindow = {
  shotId: string;
  index: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  trimInSec: number;
  trimOutSec: number;
  playbackRate: number;
  activePlaybackSec: number;
  lastIncludedVideoTimeSec: number | null;
  visualIssue?: { kind: "unavailable" | "decode_failed"; message: string };
  freezeTailSec: number;
  visualTakeId: string | null;
  speechTakeId: string | null;
  speechOffsetSec: number;
  spokenDurationSec: number | null;
  outgoingTransition: { type: "dissolve" | "dip_to_black"; durationSec: number; overlapReductionSec: number; audioCrossfadeMs: number } | null;
};
export type EpisodePreviewTimeline = {
  projectId: string;
  episodeId: string;
  snapshotKey: string;
  totalDurationSec: number;
  windows: PreviewTimelineWindow[];
  cues: Array<{ startSec: number; endSec: number; text: string }>;
};
export type PreviewTimelineResult = { ok: true; timeline: EpisodePreviewTimeline } | { ok: false; message: string };
export type PreviewSegment = Omit<PreviewTimelineWindow, "shotId"> & { shot: Shot };

export function previewTimelineSnapshotKey(workspace: ProjectWorkspace, episodeId: string): string {
  const shots = workspace.shots.filter((s) => s.episodeId === episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  const ids = new Set(shots.map((s) => s.id));
  // Include fallback take metadata too: speech probing can fall back to durationSec.
  return deterministicDigestHex(JSON.stringify({
    project: workspace.project, episode: workspace.episodes.find((e) => e.id === episodeId), shots,
    takes: workspace.takes.filter((t) => ids.has(t.shotId)), assets: workspace.assets,
  }));
}

export function previewSegmentPosition(segment: Pick<PreviewTimelineWindow, "startSec" | "activePlaybackSec" | "freezeTailSec" | "trimInSec" | "trimOutSec" | "playbackRate">, timeSec: number) {
  const offsetInShotSec = Math.max(0, timeSec - segment.startSec);
  return {
    offsetInShotSec,
    inFreezeTail: segment.freezeTailSec > 0.01 && offsetInShotSec >= segment.activePlaybackSec,
    sourceVideoTimeSec: Math.min(segment.trimOutSec, segment.trimInSec + Math.min(offsetInShotSec, segment.activePlaybackSec) * segment.playbackRate),
  };
}

/** Matches the per-clip linear afade in the export compositor; global BGM/master are separate. */
export function previewDipAudioGain(
  windows: ReadonlyArray<Pick<PreviewTimelineWindow, "startSec" | "endSec" | "outgoingTransition">>,
  index: number,
  timeSec: number,
): number {
  const current = windows[index];
  if (!current) return 1;
  const incoming = windows[index - 1]?.outgoingTransition;
  const outgoing = current.outgoingTransition;
  const clampGain = (value: number) => Math.max(0, Math.min(1, value));
  const inGain = incoming?.type === "dip_to_black"
    ? clampGain((timeSec - current.startSec) / (incoming.audioCrossfadeMs / 1000)) : 1;
  const outGain = outgoing?.type === "dip_to_black"
    ? clampGain((current.endSec - timeSec) / (outgoing.audioCrossfadeMs / 1000)) : 1;
  return inGain * outGain;
}
