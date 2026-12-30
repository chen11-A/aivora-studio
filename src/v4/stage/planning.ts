import { canonicalJson } from "../core/json";
import type { ProjectContent } from "../core/types";
import { compileAnimatic } from "../director";
import { currentAssetCandidates, currentDirectorProposal, currentOutline, plannedReferencesCurrent } from "../film";
import type { FilmEntity } from "../film";
import { compileTimeline, isRetimed, ticksPerFrame, type TimelineDocument, type RenderPlan } from "../timeline";
import { sampleScene, validateSceneStage } from "./sample";
import type { CameraKeyframe, PlannedStageShot, PoseKeyframe, SceneStage, StageBinding, StageObject, Vec3 } from "./types";

type PlanInput=Pick<ProjectContent<TimelineDocument>,"film"|"assets"|"production"|"timeline"|"scenes"|"shots"|"stage">;
export type PlannedRange=Omit<PlannedStageShot,"cameraId">;
export type StagePlanCue={beatId:string;shotId:string;text:string;kind:"action"|"dialogue";speakerId?:string;actorIds:string[];propIds:string[];startTick:number;endTick:number};
export function stagePlanningContext(input:PlanInput,sceneId:string){
 const outline=currentOutline(input.film),proposal=currentDirectorProposal(input.film);
 const scene=outline.scenes.find(x=>x.id===sceneId&&x.episodeId===input.production.activeEpisodeId);
 if(!proposal||!scene)throw Error("请先采用当前分集的导演计划并确认场次");
 const shots=proposal.shots.filter(x=>x.sceneId===sceneId);
 if(!shots.length||shots.some(x=>!plannedReferencesCurrent(input.film,proposal,x.id)))throw Error("场次导演计划或已采用参考已变化，请先复核");
 const ids=new Set(shots.flatMap(s=>s.referenceEntityIds));
 const entities=outline.entities.filter(e=>ids.has(e.id)&&e.kind!=="location");
 const location=outline.entities.find(e=>e.id===scene.locationId);
 const chosen=currentAssetCandidates(input.film).filter(c=>ids.has(c.entityId)).map(c=>{
  const asset=input.assets.find(a=>a.id===c.assetId);
  if(!asset)throw Error("计划参考素材已退出当前工程");
  return {entityId:c.entityId,candidateId:c.id,assetId:c.assetId,role:c.role,variantId:c.variantId,sha256:asset.sha256};
 }).sort((a,b)=>a.candidateId<b.candidateId?-1:a.candidateId>b.candidateId?1:0);
 const animatic=compileAnimatic(outline,proposal,input.timeline.frameRate);
 const ranges:PlannedRange[]=[],cues:StagePlanCue[]=[];
 let durationTick=0;
 for(const shot of shots){
  const timing=animatic.shots.find(x=>x.shotId===shot.id)!;
  ranges.push({shotId:shot.id,performanceInTick:durationTick,performanceOutTick:durationTick+shot.durationTick});
  for(const cue of animatic.cues.filter(x=>x.shotId===shot.id)){
   const beat=outline.beats.find(x=>x.id===cue.beatId)!;
   cues.push({beatId:beat.id,shotId:shot.id,text:beat.text,kind:beat.kind,...(beat.speakerId?{speakerId:beat.speakerId}:{}),
    actorIds:[...new Set([...(beat.characterIds??[]),...(beat.speakerId?[beat.speakerId]:[])])],propIds:beat.props??[],
    startTick:durationTick+cue.startTick-timing.startTick,endTick:durationTick+cue.endTick-timing.startTick});
  }
  durationTick+=shot.durationTick;
 }
 // Outline/script/proposal IDs are immutable; retain the exact relevant
 // ranges and adopted reference identities, not a second copy of the script.
 const basis=canonicalJson({sceneId,locationId:scene.locationId??null,outlineId:outline.id,scriptRevision:outline.scriptRevision,
  proposalId:proposal.id,entities:entities.map(e=>e.id),refs:chosen,frameRate:input.timeline.frameRate,ranges});
 return {sceneId,sceneTitle:scene.title,location,entities,ranges,cues,chosen,proposalId:proposal.id,basis,durationTick,frameTick:ticksPerFrame(input.timeline.frameRate)};
}
export type StagePlanningContext=ReturnType<typeof stagePlanningContext>;

function proxy(e:FilmEntity,index:number,count:number,makeId:()=>string):StageObject{
 const character=e.kind==="character",size:Vec3=character?[.6,1.8,.6]:[.4,.4,.4];
 return {id:makeId(),entityId:e.id,shape:character?"capsule":"box",size,
  keyframes:[{tick:0,position:[(index-(count-1)/2)*(character?1.8:1.3),size[1]/2,character?0:-2],rotation:[0,0,0]}]};
}
/** The only automatic geometry is a visibly provisional layout and camera focus
 * grounded in known speaker/participant identities. No action prose is parsed as a position. */
export function createStageProposal(context:StagePlanningContext,makeId:()=>string):SceneStage{
 const actors=context.entities.filter(e=>e.kind==="character"),props=context.entities.filter(e=>e.kind==="prop");
 const objects=[...actors.map((e,i)=>proxy(e,i,actors.length,makeId)),...props.map((e,i)=>proxy(e,i,props.length,makeId))];
 const focus=(cue:StagePlanCue|undefined):Vec3=>{
  const id=cue?.speakerId??(cue?.actorIds.length===1?cue.actorIds[0]:undefined);
  const object=objects.find(o=>o.entityId===id);
  return object?[...object.keyframes[0]!.position]:[0,1,0];
 };
 const cameras=context.ranges.map(range=>{
  const cues=context.cues.filter(c=>c.shotId===range.shotId),start=focus(cues[0]);
  const pose=(tick:number,target:Vec3):CameraKeyframe=>({tick,target,position:[target[0]+3,target[1]+2.4,target[2]+7]});
  const keyframes=[pose(0,start)];
  for(const cue of cues.slice(1)){
   const target=focus(cue);if(canonicalJson(target)!==canonicalJson(keyframes.at(-1)!.target))keyframes.push(pose(cue.startTick,target));
  }
  return {id:makeId(),name:"计划机位 "+(context.ranges.indexOf(range)+1),fov:48,keyframes};
 });
 const stage:SceneStage={sceneId:context.sceneId,durationTick:context.durationTick,objects,cameras,
  landmarks:[{id:"site:"+context.sceneId,name:(context.location?.name??context.sceneTitle)+" · 代理边界",position:[0,1,-4],size:[Math.max(4,actors.length*2+2,props.length*1.3+2),2,.25]}],
  planning:{basis:context.basis,proposalId:context.proposalId,shots:context.ranges.map((r,i)=>({...r,cameraId:cameras[i]!.id}))}};
 validateSceneStage(stage);return stage;
}
export function assertCurrentStagePlan(stage:SceneStage,context:StagePlanningContext){
 const planning=stage.planning;
 if(!planning||stage.sceneId!==context.sceneId||planning.proposalId!==context.proposalId||planning.basis!==context.basis||
    stage.durationTick!==context.durationTick||canonicalJson(planning.shots.map(({cameraId:_camera,...r})=>r))!==canonicalJson(context.ranges)||
    canonicalJson(stage.objects.map(o=>o.entityId).sort())!==canonicalJson(context.entities.map(e=>e.id).sort()))
  throw Error("场次调度依据已变化，请预览新草案，不会覆盖原调度");
}
export function samplePlannedStage(stage:SceneStage,frame:number,frameTick:number){
 if(!stage.planning||!Number.isSafeInteger(frame)||frame<0)return null;
 const tick=frame*frameTick,range=stage.planning.shots.find(s=>tick>=s.performanceInTick&&tick<s.performanceOutTick);
 if(!range)return null;
 return {...sampleScene(stage,tick,range.cameraId),frame,shotId:range.shotId};
}
const put=<T extends {tick:number}>(keys:T[],key:T)=>[...keys.filter(x=>x.tick!==key.tick),key].sort((a,b)=>a.tick-b.tick);
export function setPlannedObjectPose(stage:SceneStage,id:string,key:PoseKeyframe):SceneStage{
 const result={...stage,objects:stage.objects.map(o=>o.id===id?{...o,keyframes:put(o.keyframes,key)}:o)};
 validateSceneStage(result);return result;
}
export function setPlannedCameraPose(stage:SceneStage,id:string,key:CameraKeyframe):SceneStage{
 const result={...stage,cameras:stage.cameras.map(c=>c.id===id?{...c,keyframes:put(c.keyframes,key)}:c)};
 validateSceneStage(result);return result;
}
export type BlockingAction="move-near"|"turn-to"|"hold";
/** Human selects this movement and the target; a scene beat merely provides the approved interval. */
export function suggestBlocking(stage:SceneStage,cue:StagePlanCue,objectId:string,action:BlockingAction,targetId:string):SceneStage{
 const object=stage.objects.find(o=>o.id===objectId),range=stage.planning?.shots.find(s=>s.shotId===cue.shotId);
 if(!object||!range||cue.endTick>range.performanceOutTick||cue.startTick<range.performanceInTick||
    cue.endTick<=cue.startTick)throw Error("请选择当前卡点的对象及范围");
 if(object.keyframes.some(k=>k.tick>cue.startTick&&k.tick<cue.endTick))throw Error("该段已有手工卡点，请用逐帧编辑保留或调整，不自动覆盖");
 const before=sampleScene(stage,cue.startTick,range.cameraId).objects.find(o=>o.id===objectId)!;
 const position:Vec3=[...before.position],rotation:Vec3=[...before.rotation];
 if(action!=="hold"){
  const atEnd=sampleScene(stage,cue.endTick,range.cameraId),target=atEnd.objects.find(o=>o.id===targetId)??atEnd.landmarks.find(o=>o.id===targetId);
  if(!target||target.id===objectId)throw Error("请选择同场的其它角色、道具或地标");
  let dx=target.position[0]-position[0],dz=target.position[2]-position[2];
  let length=Math.hypot(dx,dz);
  if(length===0){dx=1;dz=0;length=1;}
  if(action==="move-near"){
   const clearance=(Math.max(object.size[0],object.size[2])+Math.max(target.size[0],target.size[2]))/2+.2;
   position[0]=target.position[0]-dx/length*clearance;position[2]=target.position[2]-dz/length*clearance;
  }
  const yaw=Math.atan2(dx,dz),difference=Math.atan2(Math.sin(yaw-rotation[1]),Math.cos(yaw-rotation[1]));
  rotation[1]+=difference;
 }
 return setPlannedObjectPose(setPlannedObjectPose(stage,objectId,{tick:cue.startTick,position:[...before.position],rotation:[...before.rotation]}),
  objectId,{tick:cue.endTick,position,rotation});
}
/** No inferred duration, retiming, or replacement. The current selected source interval
 * must be explicitly associated by the human with the same approved shot range. */
export function plannedStageBinding(input:PlanInput,stage:SceneStage,clipId:string):StageBinding{
 assertCurrentStagePlan(stage,stagePlanningContext(input,stage.sceneId));
 const plan=compileTimeline(input.timeline),span=plan.videoSpans.find(s=>s.clipId===clipId);
 if(!span)throw Error("当前实际剪辑不存在");
 const shotId=span.shotId??span.clipId,range=stage.planning!.shots.find(s=>s.shotId===shotId);
 const selection=input.production.takeSelections.find(x=>x.shotId===shotId),take=input.production.takes.find(t=>t.id===span.takeId);
 if(!range||!take||selection?.takeId!==take.id||take.shotId!==shotId||take.assetId!==span.assetId||take.staleReason||
    take.proposalId!==stage.planning!.proposalId||span.sourceInTick<take.sourceInTick||span.sourceOutTick>take.sourceOutTick||
    plan.videoSpans.filter(s=>(s.shotId??s.clipId)===shotId).length!==1||isRetimed(span.retime)||
    plan.transitions.some(t=>t.leftClipId===clipId||t.rightClipId===clipId)||
    span.sourceOutTick-span.sourceInTick!==range.performanceOutTick-range.performanceInTick)
  throw Error("当前实际片段不是同一镜头等长单片 1× 区间，需另行复核绑定");
 let previous=-1;
 for(const s of plan.videoSpans){
  const id=s.shotId??s.clipId;
  if(input.shots.find(x=>x.id===id)?.sceneId!==stage.sceneId)continue;
  const index=stage.planning!.shots.findIndex(x=>x.shotId===id);
  if(index<=previous)throw Error("当前实际镜头顺序与批准的场次调度不一致，需另行复核绑定");
  previous=index;
 }
 return {clipId,assetId:span.assetId,takeId:take.id,shotId,sceneId:stage.sceneId,cameraId:range.cameraId,sourceInTick:span.sourceInTick,sourceOutTick:span.sourceOutTick,
  performanceInTick:range.performanceInTick,performanceOutTick:range.performanceOutTick};
}

/** New guide/export must use current planned identity. Old manually authored
 * stages, unrelated scenes and ordinary audio edits retain their prior contract. */
export function assertPlannedStageRangeCurrent(input:PlanInput,plan:RenderPlan,range:{startFrame:number;endFrame:number}){
 const worlds=new Set(plan.videoSpans.filter(s=>s.outputStartFrame<range.endFrame&&s.outputStartFrame+s.outputFrames>range.startFrame)
  .map(s=>input.stage.worlds.find(w=>w.sceneId===input.shots.find(shot=>shot.id===(s.shotId??s.clipId))?.sceneId)));
 for(const world of worlds)if(world?.planning)assertCurrentStagePlan(world,stagePlanningContext(input,world.sceneId));
}
