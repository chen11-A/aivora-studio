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
  dialogueIntervals?: Array<{ start: number; end: number }>;
};
export type PreviewTimelineRequest = {
  projectId: string;
  episodeId: string;
  rehearsal?: { confirmed: true; shotId: string; scope: string };
};
export type PreviewTimelineResult =
  | { ok: true; timeline: EpisodePreviewTimeline; verifiedRehearsalScope?: string }
  | { ok: false; message: string };

// Keep identically named copies and different shots in the same episode separate.
// This correlates the reply only. The main process independently hashes the selected files.
export function rehearsalScope(workspace: ProjectWorkspace, episodeId: string, shotId: string) {
  return deterministicDigestHex(JSON.stringify([
    workspace.dirPath, workspace.project.id, episodeId, shotId, previewTimelineSnapshotKey(workspace, episodeId),
  ]));
}
export type PreviewSegment = Omit<PreviewTimelineWindow, "shotId"> & { shot: Shot };

function canonicalize(value: unknown, stripVolatile = false): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item, false));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      if (stripVolatile && (k === "updatedAt" || k === "createdAt")) continue;
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonicalize(v, false);
    }
    return out;
  }
  return value;
}

export function previewTimelineSnapshotKey(workspace: ProjectWorkspace, episodeId: string): string {
  const shots = workspace.shots.filter((s) => s.episodeId === episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  const ids = new Set(shots.map((s) => s.id));
  // Include fallback take metadata too: speech probing can fall back to durationSec.
  // Exclude volatile wall-clock updatedAt/createdAt and canonicalize key order so optimistic edits match SQLite rows.
  return deterministicDigestHex(JSON.stringify({
    project: canonicalize(workspace.project, true),
    episode: canonicalize(workspace.episodes.find((e) => e.id === episodeId), true),
    shots: shots.map((s) => canonicalize(s, true)),
    takes: workspace.takes.filter((t) => ids.has(t.shotId)).map((t) => canonicalize(t, true)),
    assets: workspace.assets.map((a) => canonicalize(a, true)),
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
