import type { ProjectContent } from "../core/types";
import { currentDirectorProposal } from "./validation";
import type { ShotTake } from "../production/types";
import { frameToTick, videoDurationTick, type TimelineDocument } from "../timeline";

export function adoptedTimeline(
  snapshot: ProjectContent<TimelineDocument>,
  shotId: string,
  assetId: string,
  take?: Pick<ShotTake, "id" | "sourceInTick" | "sourceOutTick">,
): TimelineDocument {
  if (!snapshot.shots.some((shot) => shot.id === shotId)) throw new Error("镜头不存在。");
  const asset = snapshot.assets.find((item) => item.id === assetId);
  const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
  if (!asset || asset.kind !== "video" || asset.durationTick === undefined || !track) {
    throw new Error("请先导入有效的视频素材。");
  }
  const frameTick = frameToTick(1, snapshot.timeline.frameRate);
  const sourceOutTick = Math.floor(asset.durationTick / frameTick) * frameTick;
  if (sourceOutTick < frameTick) throw new Error("视频不足一帧。");
  const adopted = {
    id: shotId,
    shotId,
    assetId,
    sourceInTick: take?.sourceInTick ?? 0,
    sourceOutTick: take?.sourceOutTick ?? sourceOutTick,
    ...(take ? { takeId: take.id } : {}),
    timelineStartTick: 0,
    ...(snapshot.timeline.audioMode === "mixed" ? { audio: { participation: "native-mix" as const, gain: 1 } } : {}),
  };
  if (track.clips.filter((clip) => (clip.shotId ?? clip.id) === shotId).length > 1) {
    throw new Error("当前镜头已拆分成多个剪辑片段，请保留现有剪辑；采用新版前先明确重组。");
  }
  const existing = track.clips.findIndex((clip) => (clip.shotId ?? clip.id) === shotId);
  const prior = track.clips[existing];
  let clips = track.clips.slice();
  if (prior) {
    clips[existing] = {
      ...adopted,
      id: prior.id,
      ...(prior.originClipId ? { originClipId: prior.originClipId } : {}),
      ...(prior.audio ? { audio: prior.audio } : {}),
    };
  } else {
    const order = currentDirectorProposal(snapshot.film)?.shots ?? snapshot.shots;
    const shotIndex = order.findIndex((shot) => shot.id === shotId);
    const later = clips.findIndex((clip) => order.findIndex((shot) => shot.id === (clip.shotId ?? clip.id)) > shotIndex);
    clips.splice(later < 0 ? clips.length : later, 0, adopted);
  }
  let cursor = 0;
  clips = clips.map((clip) => {
    const positioned = { ...clip, timelineStartTick: cursor };
    cursor += videoDurationTick(clip, snapshot.timeline.frameRate);
    return positioned;
  });
  return { ...snapshot.timeline, tracks: snapshot.timeline.tracks.map((item) => (item.id === track.id ? { ...item, clips } : item)) };
}
