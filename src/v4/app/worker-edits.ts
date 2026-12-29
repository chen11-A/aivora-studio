import {randomUUID} from "node:crypto";
import {frameToTick,videoDurationTick,type TimelineDocument} from "../timeline";
import {currentDirectorProposal} from "../film";
import type {Snapshot} from "./contracts";

export function adoptedTimeline(snapshot: Snapshot, shotId: string, assetId: string, take?:{id:string;sourceInTick:number;sourceOutTick:number}): TimelineDocument {
  if (!snapshot.shots.some((shot) => shot.id === shotId)) throw new Error("镜头不存在。");
  const asset = snapshot.assets.find((item) => item.id === assetId);
  const track = snapshot.timeline.tracks.find((item) => item.kind === "video");
  if (!asset || asset.kind !== "video" || asset.durationTick === undefined || !track) {
    throw new Error("请先导入有效的视频素材。");
  }
  const frameTick = frameToTick(1, snapshot.timeline.frameRate);
  const sourceOutTick = Math.floor(asset.durationTick / frameTick) * frameTick;
  if (sourceOutTick < frameTick) throw new Error("视频不足一帧。");
  const adopted = { id: shotId, shotId, assetId, sourceInTick: take?.sourceInTick??0, sourceOutTick:take?.sourceOutTick??sourceOutTick, ...(take?{takeId:take.id}:{}), timelineStartTick: 0, ...(snapshot.timeline.audioMode === "mixed" ? { audio: { participation: "native-mix" as const, gain: 1 } } : {}) };
  if(track.clips.filter(clip=>(clip.shotId??clip.id)===shotId).length>1)throw new Error("当前镜头已拆分成多个剪辑片段，请保留现有剪辑；采用新版前先明确重组。");
  const existing = track.clips.findIndex((clip) => clip.id === shotId);
  let clips = track.clips.slice();
  if (existing >= 0) {
    clips[existing] = adopted;
  } else {
    const order = currentDirectorProposal(snapshot.film)?.shots ?? snapshot.shots;
    const shotIndex = order.findIndex((shot) => shot.id === shotId);
    const later = clips.findIndex((clip) => order.findIndex((shot) => shot.id === (clip.shotId??clip.id)) > shotIndex);
    clips.splice(later < 0 ? clips.length : later, 0, adopted);
  }
  let cursor = 0;
  clips = clips.map((clip) => {
    const positioned = { ...clip, timelineStartTick: cursor };
    cursor += videoDurationTick(clip,snapshot.timeline.frameRate);
    return positioned;
  });
  return { ...snapshot.timeline, tracks: snapshot.timeline.tracks.map((item) => item.id === track.id ? { ...item, clips } : item) };
}

export function asMixed(timeline: TimelineDocument): TimelineDocument {
  if (timeline.audioMode === "mixed") return timeline;
  if (timeline.tracks.some(track=>track.kind==="audio"&&track.clips.some(clip=>!clip.audioRole))) throw new Error("现有独立音轨未标记声音角色，无法自动转为混音模式。");
  return { ...timeline, audioMode: "mixed", tracks: timeline.tracks.map(track => ({
    ...track, clips: track.clips.map(clip => track.kind === "video"
      ? { ...clip, audio: { participation: timeline.audioMode === "tracks" ? "mute" : "native-mix", gain: 1 } }
      : { ...clip, gain: clip.gain??1 }),
  })) };
}

export function localTake(snapshot:Snapshot,shotId:string,assetId:string){
 const proposal=currentDirectorProposal(snapshot.film);const outline=snapshot.film.outline;
 const asset=snapshot.assets.find(item=>item.id===assetId&&item.kind==="video");
 if(!proposal?.shots.some(shot=>shot.id===shotId)||!outline||!asset?.durationTick)throw new Error("请采用当前导演计划，并导入真实视频。");
 const frameTick=frameToTick(1,snapshot.timeline.frameRate);
 return {id:randomUUID(),shotId,assetId,scriptRevision:snapshot.film.scriptRevision,outlineId:outline.id,proposalId:proposal.id,referenceCandidateIds:[],sourceInTick:0,sourceOutTick:Math.floor(asset.durationTick/frameTick)*frameTick};
}
