import {randomUUID} from "node:crypto";
import {compileTimeline,frameToTick,videoDurationTick,setAudioGain,setAudioPan,setAudioClipMuted,setAudioTrackMuted,type TimelineDocument} from "../timeline";
import {currentDirectorProposal,referenceRoles} from "../film";
import {isSubtitleVoiceTrack} from "../subtitles";
import type {Snapshot,RevisionEdit} from "./contracts";
import type {ShotTake} from "../production/types";

/** The desktop offers known manual purposes without rewriting historical custom roles. */
export function manualReferenceCandidate(snapshot: Snapshot, edit: Extract<RevisionEdit,{type:"addAssetCandidate"}>) {
  const outline = snapshot.film.outline;
  if (!outline || outline.scriptRevision !== snapshot.film.scriptRevision) throw new Error("请确认当前剧本的故事节拍。");
  if (!snapshot.assets.some(asset => asset.id === edit.assetId && asset.kind === "image")) throw new Error("请选择导入的参考图片。");
  const entity = outline.entities.find(item => item.id === edit.entityId), role = edit.role === undefined ? "primary" : edit.role;
  if (!entity || !referenceRoles(entity.kind).includes(role)) throw new Error("参考用途或实体类型无效。");
  if (snapshot.film.candidates.some(candidate => candidate.outlineId === outline.id && candidate.scriptRevision === snapshot.film.scriptRevision &&
    candidate.entityId === entity.id && candidate.role === role && candidate.variantId === edit.variantId && candidate.assetId === edit.assetId)) throw new Error("该参考用途和版本已加入此素材。");
  return { id: randomUUID(), entityId: edit.entityId, assetId: edit.assetId, scriptRevision: snapshot.film.scriptRevision, outlineId: outline.id, role, variantId: edit.variantId };
}

export function adoptedTimeline(snapshot: Snapshot, shotId: string, assetId: string, take?:Pick<ShotTake,"id"|"sourceInTick"|"sourceOutTick">): TimelineDocument {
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
  const existing = track.clips.findIndex(clip => (clip.shotId??clip.id)===shotId);
  const prior=track.clips[existing];
  let clips = track.clips.slice();
  if (prior) {
    clips[existing] = {...adopted,id:prior.id,...(prior.originClipId?{originClipId:prior.originClipId}:{}),...(prior.audio?{audio:prior.audio}:{})};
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

/** Preserve native audio ownership on explicit guided replacement; never synthesize or extract a track. */
export async function checkGuidedAudio(timeline:TimelineDocument,take:ShotTake,hasAudio:(id:string)=>Promise<boolean>){
  if(!take.stageGuide)return;
  const prior=compileTimeline(timeline).videoSpans.find(c=>c.shotId===take.shotId);
  if(prior?.nativeAudio?.gain&&!await hasAudio(take.assetId)&&(timeline.audioMode==="mixed"||await hasAudio(prior.assetId)))
    throw Error("回片没有音轨，不能替换当前启用的镜头原声。原剪辑未改动；请先另行确认声音安排。");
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

/** Ordinary authored audio only; subtitle-owned voices keep their strict
 * source placement and unit-gain contract. One replacement = one Undo. */
export function editIndependentAudioMix(timeline:TimelineDocument,edit:Extract<RevisionEdit,{type:"setAudioGain"|"setAudioPan"|"setAudioClipMuted"|"setAudioTrackMuted"}>):TimelineDocument {
  if(isSubtitleVoiceTrack(edit.trackId))throw new Error("字幕派生配音保持原绑定与音量；请在字幕面板移除或重新应用配音。");
  switch(edit.type){
    case "setAudioGain": return setAudioGain(timeline,edit.trackId,edit.clipId,edit.gain);
    case "setAudioPan": return setAudioPan(timeline,edit.trackId,edit.clipId,edit.pan);
    case "setAudioClipMuted": return setAudioClipMuted(timeline,edit.trackId,edit.clipId,edit.muted);
    case "setAudioTrackMuted": return setAudioTrackMuted(timeline,edit.trackId,edit.muted);
  }
}
