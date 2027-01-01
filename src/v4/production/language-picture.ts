import {z} from "zod";
import {currentAssetCandidates,currentDirectorProposal} from "../film";
import type {ProjectSnapshot} from "../core/types";
import {compileTimeline,isRetimed,type TimelineDocument} from "../timeline";
import {compileVoiceTracks,selectSubtitleLanguage} from "../subtitles";

const id=z.string().min(1).max(1024),sha=z.string().regex(/^[a-f0-9]{64}$/),tick=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const source=z.object({takeId:id,assetId:id,sha256:sha,sourceInTick:tick,sourceOutTick:tick}).strict();
export const languagePictureReviewSchema=z.object({
 projectId:id,episodeId:id,revision:tick,language:id,shotId:id,clipId:id,timelineStartTick:tick,timelineEndTick:tick,
 localGeneration:z.object({engine:z.literal("MuseTalk 1.5"),imageId:z.string().regex(/^sha256:[a-f0-9]{64}$/),revision:z.literal("69963839c0cdb66f63a6530c98a329dc3015138b")}).strict().optional(),
 original:source,candidate:source,voices:z.array(z.object({lineId:id,variantRevision:tick,assetId:id,sha256:sha,sourceInTick:tick,sourceOutTick:tick,timelineStartTick:tick}).strict()).min(1),manualReviewed:z.literal(true),
}).strict();
export type LanguagePictureReview=z.infer<typeof languagePictureReviewSchema>;

export type LanguagePictureInput=Omit<LanguagePictureReview,"manualReviewed"|"candidate"|"localGeneration">;
export function languagePictureInput(snapshot:ProjectSnapshot<TimelineDocument>,language:string,shotId:string):LanguagePictureInput {
 const episodeId=snapshot.production.activeEpisodeId,proposal=currentDirectorProposal(snapshot.film);
 const doc=snapshot.production.subtitleDocuments.find(d=>d.episodeId===episodeId)?.document;
 const shot=proposal?.shots.find(s=>s.id===shotId);
 const selected=snapshot.production.takeSelections.find(s=>s.shotId===shot?.id);
 const prior=snapshot.production.takes.find(t=>t.id===selected?.takeId);
 if(!episodeId||!doc||!proposal||!shot||!prior||selected?.locked||!shot.lines.length||
    snapshot.scenes.find(s=>s.id===shot.sceneId)?.episodeId!==episodeId)throw Error("语种回片需要当前分集未锁定、已采用的对白镜头及独立本稿候选。");
 const currentRefs=currentAssetCandidates(snapshot.film);
 if(prior.shotId!==shot.id||prior.scriptRevision!==proposal.scriptRevision||prior.outlineId!==proposal.outlineId||prior.proposalId!==proposal.id||prior.staleReason||
    prior.referenceCandidateIds.some(id=>!currentRefs.some(c=>c.id===id&&shot.referenceEntityIds.includes(c.entityId))))throw Error("语种回片候选或其导演参考已过期。");
 const clips=snapshot.timeline.tracks.find(t=>t.kind==="video")?.clips.filter(c=>(c.shotId??c.id)===shot.id)??[],clip=clips[0];
 const plan=compileTimeline(snapshot.timeline);
 const span=plan.videoSpans.find(s=>s.clipId===clip?.id);
 if(clips.length!==1||!clip||!span||clip.takeId!==prior.id||clip.assetId!==prior.assetId||isRetimed(clip.retime)||span.nativeAudio||
    plan.audioSpans.some(a=>a.role==="dialogue"&&a.gain&&!a.trackId.startsWith("subtitle-voice:")&&a.timelineStartTick<span.timelineEndTick&&a.timelineEndTick>span.timelineStartTick)||
    plan.transitions.some(t=>t.leftClipId===clip.id||t.rightClipId===clip.id)||
    snapshot.production.episodeOverlays?.some(o=>o.episodeId===episodeId&&o.document.clips.length))throw Error("语种回片要求完整等长 1×、无转场、无主画面叠加、原声或未按字幕语种绑定对白重叠的窗口。");
 const originalAsset=snapshot.assets.find(a=>a.id===prior.assetId&&a.kind==="video");
 if(!originalAsset||clip.sourceOutTick>(originalAsset.durationTick??0))throw Error("语种回片必须为不同的已登记完整实际视频。");
 const lines=doc.lines.filter(l=>l.shotId===shot.id&&l.originClipId===(clip.originClipId??clip.id)&&l.videoAssetId===clip.assetId&&(l.takeId===undefined||l.takeId===clip.takeId));
 if(!lines.length||shot.lines.some(l=>!lines.some(s=>s.beatId===l.beatId&&s.sourceText===l.text))||lines.some(l=>!shot.lines.some(s=>s.beatId===l.beatId&&s.text===l.sourceText)))throw Error("语种回片需要当前镜头全部计划对白的实际源定位。");
 const voiceTracks=compileVoiceTracks(selectSubtitleLanguage(doc,language),plan,snapshot.assets);
 const voices=lines.map(line=>{
  const variant=line.variants.find(v=>v.language===language),voice=variant?.voice;
  const asset=snapshot.assets.find(a=>a.id===voice?.assetId&&a.kind==="audio");
  const placement=voiceTracks.find(t=>t.id===`subtitle-voice:${line.id}`)?.clips[0];
  if(!variant?.manual||!voice||!asset||!placement)throw Error("语种回片必须关联当前语种已人工绑定的实际配音。");
  return {lineId:line.id,variantRevision:variant.revision,assetId:asset.id,sha256:asset.sha256,sourceInTick:voice.sourceInTick,sourceOutTick:voice.sourceOutTick,timelineStartTick:placement.timelineStartTick};
 });
 return {projectId:snapshot.project.id,episodeId,revision:snapshot.revision,language,shotId:shot.id,clipId:clip.id,timelineStartTick:span.timelineStartTick,timelineEndTick:span.timelineEndTick,
  original:{takeId:prior.id,assetId:originalAsset.id,sha256:originalAsset.sha256,sourceInTick:clip.sourceInTick,sourceOutTick:clip.sourceOutTick},
  voices};
}

export function languagePictureBasis(snapshot:ProjectSnapshot<TimelineDocument>,language:string,takeId:string):Omit<LanguagePictureReview,"manualReviewed"> {
 const take=snapshot.production.takes.find(t=>t.id===takeId);
 if(!take||take.stageGuide||take.group||take.staleReason)throw Error("语种回片候选或其导演参考已过期。");
 const input=languagePictureInput(snapshot,language,take.shotId),proposal=currentDirectorProposal(snapshot.film)!;
 const shot=proposal.shots.find(s=>s.id===take.shotId)!,refs=currentAssetCandidates(snapshot.film);
 if(take.id===input.original.takeId||take.scriptRevision!==proposal.scriptRevision||take.outlineId!==proposal.outlineId||take.proposalId!==proposal.id||
    take.referenceCandidateIds.some(id=>!refs.some(c=>c.id===id&&shot.referenceEntityIds.includes(c.entityId))))throw Error("语种回片候选或其导演参考已过期。");
 const asset=snapshot.assets.find(a=>a.id===take.assetId&&a.kind==="video");
 if(!asset||asset.sha256===input.original.sha256||asset.durationTick!==take.sourceOutTick||take.sourceInTick!==0||take.sourceOutTick!==input.timelineEndTick-input.timelineStartTick)throw Error("语种回片必须为不同的已登记完整等长实际视频。");
 return {...input,candidate:{takeId:take.id,assetId:asset.id,sha256:asset.sha256,sourceInTick:0,sourceOutTick:take.sourceOutTick}};
}
