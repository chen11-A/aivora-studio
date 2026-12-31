import {canonicalJson} from "../core/json";
import {currentDirectorProposal} from "../film";
import {compileTimeline,mapVideoFrame,type VideoRenderSpan} from "../timeline";
import type {Snapshot} from "./contracts";

/** Local project frames, zero based. A split shot must still occupy one contiguous interval. */
export function displayEndpoint(snapshot: Snapshot,shotId:string,at:"first"|"last"|number){
 const proposal=currentDirectorProposal(snapshot.film),episodeId=snapshot.production.activeEpisodeId;
 const shot=proposal?.shots.find(s=>s.id===shotId);
 if(!proposal||!episodeId||!shot||!snapshot.scenes.some(s=>s.id===shot.sceneId&&s.episodeId===episodeId))
   throw Error("请先选择当前分集已确认导演计划中的镜头。");
 const plan=compileTimeline(snapshot.timeline);
 const spans=plan.videoSpans.filter(s=>s.shotId===shotId);
 const first=spans[0],last=spans.at(-1);
 if(!first||!last||spans.some((s,i)=>i>0&&spans[i-1]!.timelineEndTick!==s.timelineStartTick))
   throw Error("镜头缺少已采用片段或已分散到多个位置。");
 const outputFrames=last.outputStartFrame+last.outputFrames-first.outputStartFrame;
 const offset=at==="first"?0:at==="last"?outputFrames-1:at;
 if(!Number.isSafeInteger(offset)||offset<0||offset>=outputFrames)throw Error("指定切点超出实际剪辑范围。");
 const displayFrame=first.outputStartFrame+offset,mapping=mapVideoFrame(plan,displayFrame);
 if(!mapping||mapping.contributors.length!==1||mapping.span.shotId!==shotId)
   throw Error("叠化中的显示帧不能作独立原画参照。");
 const selected=snapshot.production.takeSelections.find(s=>s.shotId===shotId)?.takeId;
 if(!selected||!spans.some(s=>s.takeId===selected))throw Error("采用记录与当前剪辑不一致。");
 const span=mapping.span,take=snapshot.production.takes.find(t=>t.id===span.takeId&&t.shotId===shotId);
 const asset=snapshot.assets.find(a=>a.id===span.assetId&&a.kind==="video");
 if(!take||!asset||take.assetId!==asset.id||take.staleReason||take.proposalId!==proposal.id||
    take.outlineId!==proposal.outlineId||take.scriptRevision!==proposal.scriptRevision||
    span.sourceInTick<take.sourceInTick||span.sourceOutTick>take.sourceOutTick||
    (span.takeId!==selected&&!spans.some(s=>s.lockedSource)))
   throw Error("剪辑引用的素材、版本或有效源范围已经变化。");
 return {assetId:asset.id,sha256:asset.sha256,takeId:take.id,clipId:span.clipId,
   displayFrame,sourceTick:mapping.sourceTick,outputFrames,frameRate:plan.frameRate};
}

/** Select actual neighbouring occurrences, never an inbox take or an uncut source tail. */
export function continuityBasis(snapshot:Snapshot,shotId:string){
 const proposal=currentDirectorProposal(snapshot.film),episodeId=snapshot.production.activeEpisodeId;
 const target=proposal?.shots.find(shot=>shot.id===shotId);
 if(!proposal||!target||!episodeId||!snapshot.scenes.some(s=>s.id===target.sceneId&&s.episodeId===episodeId))throw Error("请先选择当前分集已确认导演计划中的镜头。");
 const plan=compileTimeline(snapshot.timeline),spans=plan.videoSpans;
 const occurrences=(id:string)=>spans.filter(span=>span.shotId===id);
 function adopted(span:VideoRenderSpan){
  const take=snapshot.production.takes.find(t=>t.id===span.takeId&&t.shotId===span.shotId);
  const asset=snapshot.assets.find(a=>a.id===span.assetId&&a.kind==="video");
  if(!take||!asset||take.assetId!==asset.id||take.staleReason||take.proposalId!==proposal!.id||
    take.outlineId!==proposal!.outlineId||take.scriptRevision!==proposal!.scriptRevision||
    !snapshot.production.takeSelections.some(s=>s.shotId===take.shotId&&s.takeId&&
     (s.takeId===take.id||occurrences(take.shotId).some(p=>p.lockedSource&&p.takeId===s.takeId)))||
    span.sourceInTick<take.sourceInTick||span.sourceOutTick>take.sourceOutTick)throw Error("只支持当前实际采用的视频片段；不要使用历史候选或超出候选的源范围。");
  return {clipId:span.clipId,takeId:take.id,shotId:take.shotId,assetId:asset.id,sha256:asset.sha256,byteLength:asset.byteLength,
   sourceInTick:span.sourceInTick,sourceOutTick:span.sourceOutTick,outputStartFrame:span.outputStartFrame,outputFrames:span.outputFrames,
   ...(span.retime?{retime:span.retime}:{}),...(span.transitionIn?{transitionIn:span.transitionIn}:{})};
 }
 const placed=occurrences(shotId);
 if(placed.length>1)displayEndpoint(snapshot,shotId,"first");
 let previous:VideoRenderSpan|undefined, targetPlacement:ReturnType<typeof adopted>|null=null;
 if(placed.length){
  const span=placed[0]!;
  if(span.transitionIn)throw Error("目标镜头已叠化，不能取单帧作线性接续。");
  targetPlacement=adopted(span);
  previous=spans[spans.indexOf(span)-1];
 }else{
  if(snapshot.production.takeSelections.some(s=>s.shotId===shotId&&s.takeId))throw Error("已采用目标镜头没有实际片段，请先确认时间线。");
  const preceding=proposal.shots[proposal.shots.indexOf(target)-1];
  if(preceding&&spans.at(-1)?.shotId===preceding.id)previous=spans.at(-1);
 }
 if(!previous?.shotId)throw Error("没有明确相邻且已采用的前镜。");
 const priorShot=proposal.shots.find(s=>s.id===previous!.shotId);
 if(!priorShot||priorShot.id===target.id||priorShot.sceneId!==target.sceneId)throw Error("跨场次需重新建立空间参考，不继承上一场尾帧。");
 if(displayEndpoint(snapshot,previous.shotId,"last").clipId!==previous.clipId)throw Error("前镜已重排，请重新选择接点。");
 const prior=adopted(previous),displayFrame=previous.outputStartFrame+previous.outputFrames-1;
 const mapping=mapVideoFrame(plan,displayFrame);
 if(!mapping||mapping.contributors.length!==1||mapping.span.clipId!==prior.clipId)throw Error("末帧包含多个画面贡献者，不能作为单镜原画参照。");
 return {projectId:snapshot.project.id,episodeId,proposalId:proposal.id,scriptRevision:proposal.scriptRevision,sceneId:target.sceneId,targetShotId:shotId,
  previous:prior,targetPlacement,displayFrame,sourceTick:mapping.sourceTick,width:plan.width,height:plan.height,frameRate:plan.frameRate};
}
export type ContinuityBasis=ReturnType<typeof continuityBasis>;
export function isCurrentContinuity(snapshot:Snapshot,basis:ContinuityBasis):boolean{
 try{return canonicalJson(continuityBasis(snapshot,basis.targetShotId))===canonicalJson(basis);}catch{return false;}
}
export type ContinuityReceipt={
 kind:"adopted-v1-tail-reference";revision:number;basis:ContinuityBasis;
 source:{index:number;pts:string;firstPts:string;timeBase:string};
 png:{fileName:"tail.png";sha256:string;byteLength:number};
}&({version:1}|{version:2;receiptId:string});
export type ContinuityStatus="current"|"historical"|"damaged";
