import {
  compileTimeline,
  type TimelineClip,
  type TimelineDocument,
  type TimelineTrack,
} from "./document";

function getTrack(document: TimelineDocument, id: string): TimelineTrack {
  const track = document.tracks.find((item) => item.id === id);
  if (!track) throw new Error(`轨道不存在：${id}`);
  return track;
}

function updateTrack(
  document: TimelineDocument,
  track: TimelineTrack,
  clips: readonly TimelineClip[],
): TimelineDocument {
  const next: TimelineDocument = {
    ...document,
    tracks: document.tracks.map((item) => item.id === track.id ? { ...item, clips } : item),
  };
  compileTimeline(next);
  return next;
}

function rippleVideo(clips: readonly TimelineClip[]): readonly TimelineClip[] {
  let start = 0;
  return clips.map((clip) => {
    const next = { ...clip, timelineStartTick: start };
    start += clip.sourceOutTick - clip.sourceInTick;
    return next;
  });
}

/**
 * Trim only this placement; source identity never changes. Video trim ripples
 * following picture placements; explicit audio remains absolute. If shortening
 * picture would truncate an independent audio clip, reject rather than silently
 * destroying audio. A later atomic composite command can edit both tracks.
 */
export function trimClip(
  document: TimelineDocument,
  trackId: string,
  clipId: string,
  sourceInTick: number,
  sourceOutTick: number,
): TimelineDocument {
  compileTimeline(document);
  const track = getTrack(document, trackId);
  if (!track.clips.some((clip) => clip.id === clipId)) throw new Error(`片段不存在：${clipId}`);
  const clips = track.clips.map((clip) =>
    clip.id === clipId ? { ...clip, sourceInTick, sourceOutTick } : clip,
  );
  return updateTrack(document, track, track.kind === "video" ? rippleVideo(clips) : clips);
}

/** Reorder the primary track by an exact permutation of placement IDs. */
export function reorderVideoClips(
  document: TimelineDocument,
  trackId: string,
  orderedIds: readonly string[],
): TimelineDocument {
  compileTimeline(document);
  const track = getTrack(document, trackId);
  if (track.kind !== "video") throw new Error("仅可对主画面轨道进行此操作");
  const byId = new Map(track.clips.map((clip) => [clip.id, clip]));
  if (
    orderedIds.length !== track.clips.length
    || new Set(orderedIds).size !== orderedIds.length
    || orderedIds.some((id) => !byId.has(id))
  ) {
    throw new Error("镜头顺序必须包含每个现有片段且仅一次");
  }
  return updateTrack(document, track, rippleVideo(orderedIds.map((id) => byId.get(id)!)));
}

/** Append a placement, creating its requested primary video track if absent. */
export function appendVideoClip(
  document: TimelineDocument,
  trackId: string,
  clip: Omit<TimelineClip, "timelineStartTick">,
): TimelineDocument {
  const plan = compileTimeline(document);
  const track = document.tracks.find((item) => item.id === trackId);
  const placement = { ...clip, timelineStartTick: plan.totalTicks };
  if (track) {
    if (track.kind !== "video") throw new Error("目标不是主画面轨道");
    return updateTrack(document, track, [...track.clips, placement]);
  }
  const next: TimelineDocument = {
    ...document,
    tracks: [...document.tracks, { id: trackId, kind: "video", clips: [placement] }],
  };
  compileTimeline(next);
  return next;
}
