import type { VideoTransitionEdit } from "./transition";
import { frameToTick, type FrameRate } from "./time";
import { isRetimed, videoDurationTick, type VideoRetime } from "./retime";
import {
  compileTimeline, validateAudioPan,
  type TimelineClip,
  type TimelineDocument,
  type TimelineTrack,
  type VideoAudio,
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

function rippleVideo(clips: readonly TimelineClip[], rate: FrameRate): readonly TimelineClip[] {
  let start = 0;
  return clips.map((clip) => {
    const next = { ...clip, timelineStartTick: start };
    start += videoDurationTick(clip, rate);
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
  return updateTrack(document, track, track.kind === "video" ? rippleVideo(clips, document.frameRate) : clips);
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
  return updateTrack(document, track, rippleVideo(orderedIds.map((id) => byId.get(id)!), document.frameRate));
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

/** Split at a global frame, preserving exact asset time and original shot on both occurrences. */
export function splitVideoClip(
  document: TimelineDocument, trackId: string, clipId: string, atFrame: number, newClipId: string,
): TimelineDocument {
  compileTimeline(document);
  const track = getTrack(document, trackId);
  if (track.kind !== "video") throw new Error("只能分割画面片段");
  const clip = track.clips.find((item) => item.id === clipId);
  if (!clip) throw new Error("片段不存在");
  if (clip.transitionIn || track.clips.some((item) => item.transitionIn?.leftClipId === clip.id)) throw new Error("请先取消相邻叠化再分割镜头");
  if (isRetimed(clip.retime)) throw new Error("请先恢复普通速度再分割变速或定格片段");
  const atTick = frameToTick(atFrame, document.frameRate);
  const offsetTick = atTick - clip.timelineStartTick;
  const duration = clip.sourceOutTick - clip.sourceInTick;
  if (offsetTick <= 0 || offsetTick >= duration) throw new RangeError("分割点必须位于片段内部");
  const sourceCut = clip.sourceInTick + offsetTick;
  const shotId = clip.shotId ?? clip.id;
  const originClipId = clip.originClipId ?? clip.id;
  return updateTrack(document, track, track.clips.flatMap((item) => item.id === clipId ? [
    { ...clip, shotId, originClipId, sourceOutTick: sourceCut },
    { ...clip, id: newClipId, shotId, originClipId, sourceInTick: sourceCut, timelineStartTick: atTick },
  ] : [item]));
}

/** Roll two adjacent sources together: total duration and untouched placements stay unchanged.
 * Caller/storage checks actual source duration and applies the resulting document once.
 */
export function rollVideoCut(
  document: TimelineDocument, trackId: string, leftClipId: string, rightClipId: string, deltaFrames: number,
): TimelineDocument {
  compileTimeline(document);
  const track = getTrack(document, trackId);
  if (track.kind !== "video") throw new Error("只能滚动主画面剪点");
  const index = track.clips.findIndex((item) => item.id === leftClipId);
  const left = track.clips[index], right = track.clips[index + 1];
  if (index < 0 || !left || !right || right.id !== rightClipId) throw new Error("滚动剪点要求两个相邻片段");
  if (isRetimed(left.retime) || isRetimed(right.retime)) throw new Error("变速或定格相邻剪点暂不支持滚动，请先恢复普通速度");
  if (!Number.isSafeInteger(deltaFrames)) throw new RangeError("滚动剪点必须是整数帧");
  const delta = Math.sign(deltaFrames) * frameToTick(Math.abs(deltaFrames), document.frameRate);
  return updateTrack(document, track, rippleVideo(track.clips.map((item) =>
    item.id === left.id ? { ...item, sourceOutTick: item.sourceOutTick + delta }
      : item.id === right.id ? { ...item, sourceInTick: item.sourceInTick + delta } : item,
  ), document.frameRate));
}

/** Move independent audio in absolute episode time, supporting J/L cuts. */
export function moveAudioClip(
  document: TimelineDocument, trackId: string, clipId: string, timelineStartTick: number,
): TimelineDocument {
  compileTimeline(document);
  const track = getTrack(document, trackId);
  if (track.kind !== "audio") throw new Error("只能移动独立音频片段");
  if (!track.clips.some((item) => item.id === clipId)) throw new Error("片段不存在");
  return updateTrack(document, track, track.clips.map((item) =>
    item.id === clipId ? { ...item, timelineStartTick } : item,
  ));
}

export function appendAudioClip(
  document: TimelineDocument, trackId: string, clip: TimelineClip,
): TimelineDocument {
  compileTimeline(document);
  const track = document.tracks.find((item) => item.id === trackId);
  if (track) {
    if (track.kind !== "audio") throw new Error("目标不是独立音轨");
    return updateTrack(document, track, [...track.clips, clip]);
  }
  const next: TimelineDocument = {
    ...document, tracks: [...document.tracks, { id: trackId, kind: "audio", clips: [clip] }],
  };
  compileTimeline(next);
  return next;
}

export function setVideoAudio(
  document: TimelineDocument, trackId: string, clipId: string, audio: VideoAudio,
): TimelineDocument {
  compileTimeline(document);
  const track = getTrack(document, trackId);
  if (track.kind !== "video" || document.audioMode !== "mixed") throw new Error("请选择 mixed 模式的画面片段");
  if (!track.clips.some((item) => item.id === clipId)) throw new Error("片段不存在");
  return updateTrack(document, track, track.clips.map((item) =>
    item.id === clipId ? { ...item, audio: { ...audio } } : item,
  ));
}

export function setAudioGain(
  document: TimelineDocument, trackId: string, clipId: string, gain: number,
): TimelineDocument {
  if (!Number.isFinite(gain)) throw new RangeError("音量必须在 0 到 2 之间");
  compileTimeline(document);
  const track = getTrack(document, trackId);
  if (track.kind !== "audio" || !track.clips.some((item) => item.id === clipId)) {
    throw new Error("独立音频片段不存在");
  }
  return updateTrack(document, track, track.clips.map((item) =>
    item.id === clipId ? { ...item, gain } : item,
  ));
}


/** Mute changes participation without overwriting the authored gain. Disabling
 * mute removes the optional flag, preserving all previous clip/track choices. */
function withMuted<T extends { readonly muted?: true }>(item: T, muted: boolean): T {
  if (typeof muted !== "boolean") throw new Error("静音开关无效");
  if (muted) return { ...item, muted: true };
  const { muted: previous, ...rest } = item;
  return previous === undefined ? item : rest as T;
}
export function setAudioClipMuted(document: TimelineDocument, trackId: string, clipId: string, muted: boolean): TimelineDocument {
  compileTimeline(document);
  const track = getTrack(document, trackId);
  if (track.kind !== "audio" || !track.clips.some(clip => clip.id === clipId)) throw new Error("独立音频片段不存在");
  return updateTrack(document, track, track.clips.map(clip => clip.id === clipId ? withMuted(clip, muted) : clip));
}
export function setAudioTrackMuted(document: TimelineDocument, trackId: string, muted: boolean): TimelineDocument {
  compileTimeline(document);
  const track = getTrack(document, trackId);
  if (track.kind !== "audio") throw new Error("只能静音独立音轨");
  const next = { ...document, tracks: document.tracks.map(item => item.id === trackId ? withMuted(item, muted) : item) };
  compileTimeline(next); // restoring audible clips must recheck ownership/overlap
  return next;
}


/** A single document replacement is one undoable command. Existing audio stays absolute;
 * native audio must be explicitly disabled before changing picture timing.
 */
export function setVideoRetime(
  document: TimelineDocument, trackId: string, clipId: string, retime?: VideoRetime,
): TimelineDocument {
  compileTimeline(document);
  const track = getTrack(document, trackId);
  if (track.kind !== "video" || !track.clips.some((clip) => clip.id === clipId)) throw new Error("画面片段不存在");
  const clips = track.clips.map((clip) => {
    if (clip.id !== clipId) return clip;
    const next = { ...clip };
    if (retime === undefined) delete next.retime;
    else next.retime = { ...retime };
    return next;
  });
  return updateTrack(document, track, rippleVideo(clips, document.frameRate));
}


/** Set/remove an explicit incoming transition as a single immutable timeline edit.
 * Attaching to a different neighbor requires explicitly setting a new transition.
 */
export function setVideoTransition(
  document: TimelineDocument, trackId: string, rightClipId: string, transition?: VideoTransitionEdit,
): TimelineDocument {
  compileTimeline(document);
  const track = getTrack(document, trackId);
  if (track.kind !== "video") throw new Error("叠化仅支持主画面轨道");
  const index = track.clips.findIndex((clip) => clip.id === rightClipId);
  if (index < 0) throw new Error("叠化片段不存在");
  if (transition !== undefined && index === 0) throw new Error("首镜头没有左侧叠化来源");
  const clips = track.clips.map((item) => {
    if (item.id !== rightClipId) return item;
    const next = { ...item };
    if (transition === undefined) delete next.transitionIn;
    else next.transitionIn = { ...transition, leftClipId: track.clips[index - 1]!.id };
    return next;
  });
  return updateTrack(document, track, clips);
}


/** Linear independent stereo balance, persisted in a single timeline command. */
export function setAudioPan(
  document: TimelineDocument, trackId: string, clipId: string, pan: number,
): TimelineDocument {
  compileTimeline(document); validateAudioPan(pan);
  const track = getTrack(document, trackId);
  if (track.kind !== "audio" || !track.clips.some((clip) => clip.id === clipId)) throw new Error("独立音频片段不存在");
  return updateTrack(document, track, track.clips.map((clip) => {
    if (clip.id !== clipId) return clip;
    const next = { ...clip };
    if (pan === 0) delete next.pan; else next.pan = pan;
    return next;
  }));
}

/** Delete an independent audio clip; drops empty non-primary audio track automatically. */
export function removeAudioClip(
  document: TimelineDocument, trackId: string, clipId: string,
): TimelineDocument {
  compileTimeline(document);
  const track = getTrack(document, trackId);
  if (track.kind !== "audio" || !track.clips.some((clip) => clip.id === clipId)) {
    throw new Error("独立音频片段不存在");
  }
  const remaining = track.clips.filter((clip) => clip.id !== clipId);
  const next: TimelineDocument = {
    ...document,
    tracks: remaining.length > 0
      ? document.tracks.map((item) => item.id === track.id ? { ...item, clips: remaining } : item)
      : document.tracks.filter((item) => item.id !== track.id),
  };
  compileTimeline(next);
  return next;
}

