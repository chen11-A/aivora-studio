import { canonicalJson } from "../core/json";
import { stateDescriptions, visitStory } from "../film/events";
import type { FilmBeat, FilmOutline } from "../film";
import type { FrameRate } from "../timeline";
import { compileDirectorRequest, directorScope, type DirectorRequest, type ReferenceEvidence } from "./director";

/** Local application bounds, not a model context window or token-count estimate. */
export type DirectorUnitBounds = { maxBeats:number; maxInputBytes:number; maxReplyBytes:number };
export const DIRECTOR_UNIT_BOUNDS:DirectorUnitBounds={maxBeats:32,maxInputBytes:64*1024,maxReplyBytes:32*1024};
export type DirectorUnitContext = {
  version:1; parentOutlineHash:string; parentPlanId:string; start:number; end:number;
  continuation?:{sceneId:string;previousBeat:FilmBeat;confirmedState:Record<string,string>};
  inherited?: { beatId: string; facts: string[] }[];
};
export type DirectorUnit = { start:number;end:number;request:DirectorRequest;inputBytes:number;replySkeletonBytes:number };
export type DirectorUnitPlan = { bounds:DirectorUnitBounds; planId:string; units:DirectorUnit[] };
export const directorJsonBytes=(value:unknown)=>Buffer.byteLength(canonicalJson(value),"utf8");
const beatEntities=(beat:FilmBeat)=>[...(beat.speakerId?[beat.speakerId]:[]),...(beat.characterIds??[]),...(beat.props??[]),
 ...Object.keys(beat.stateBefore??{}),...Object.keys(beat.stateAfter??{})];

function replySkeleton(request:DirectorRequest):number{
 const {outline,selectedReferences,minimumBeatFrames,frameRate,planId}=request.data;
 const shots=outline.beats.map((beat,i)=>{
  const location=outline.scenes.find(scene=>scene.id===beat.sceneId)?.locationId;
  const referenceEntityIds=[...new Set([...beatEntities(beat),...(location?[location]:[])])];
  return {id:"s"+i,sceneId:beat.sceneId,title:"镜",beatIds:[beat.id],
   lines:beat.kind==="dialogue"?[{beatId:beat.id,speakerId:beat.speakerId,text:beat.text}]:[],
   durationTick:minimumBeatFrames[i]!.frames*240000*frameRate.den/frameRate.num,referenceEntityIds,
   referenceCandidateIds:referenceEntityIds.flatMap(id=>selectedReferences.find(ref=>ref.entityId===id)?.candidateId??[])};
 });
 // A concrete feasible shape for budgeting, not a promise about model verbosity.
 return directorJsonBytes({requestId:request.requestId,scriptRevision:outline.scriptRevision,outlineId:outline.id,planId,shots,proposedExpansions:[]});
}
export function compileDirectorUnits(outline:FilmOutline,selectedReferences:ReferenceEvidence[],frameRate:FrameRate,
  planId:string,bounds:DirectorUnitBounds=DIRECTOR_UNIT_BOUNDS):DirectorUnitPlan {
 if(!Number.isSafeInteger(bounds.maxBeats)||bounds.maxBeats<1||bounds.maxBeats>DIRECTOR_UNIT_BOUNDS.maxBeats||
  !Number.isSafeInteger(bounds.maxInputBytes)||bounds.maxInputBytes<1||bounds.maxInputBytes>DIRECTOR_UNIT_BOUNDS.maxInputBytes||
  !Number.isSafeInteger(bounds.maxReplyBytes)||bounds.maxReplyBytes<1||bounds.maxReplyBytes>DIRECTOR_UNIT_BOUNDS.maxReplyBytes)
  throw Error("无效的本地导演分单元预算。");
 const outlineHash=directorScope(outline,selectedReferences).outlineHash;
 const base={scriptRevision:outline.scriptRevision,frameRate,maxOutputTokens:8192};
 const inherited = new Map<string,string[]>();
 visitStory(outline, (beat,state) => {
  if (!state.states.size && !state.known.size && !state.hands.size) return;
  // A state explicitly repeated in this beat is already in the request. Keep
  // carry-over knowledge, grips and genuinely implicit states in full.
  const facts = stateDescriptions(outline, state, new Set(beatEntities(beat)), beat.stateBefore);
  if (facts.length) inherited.set(beat.id, facts);
 });
 let state:Record<string,string>=Object.create(null),lastScene:string|undefined,stateCursor=0;
 // The greedy planner visits starts in order. Advance confirmed state once,
 // rather than keeping a growing scene-state copy for every novel beat.
 function continuationAt(start:number):DirectorUnitContext["continuation"]{
  while(stateCursor<start){
   const beat=outline.beats[stateCursor++]!;
   if(lastScene!==beat.sceneId)state=Object.create(null);
   if(beat.recallAfter){lastScene=undefined;continue;}
   lastScene=beat.sceneId;Object.assign(state,beat.stateBefore??{},beat.stateAfter??{});
  }
  if(start>0&&!outline.beats[start]!.recallAfter&&lastScene===outline.beats[start]!.sceneId)
   return {sceneId:lastScene,previousBeat:outline.beats[start-1]!,confirmedState:{...state}};
 }
 function build(start:number,end:number,whole=false):DirectorUnit {
  let request:DirectorRequest;
  if(whole)request=compileDirectorRequest({...base,outline,selectedReferences,planId});
  else{
   const beats=outline.beats.slice(start,end),sceneIds=new Set(beats.map(beat=>beat.sceneId));
   const scenes=outline.scenes.filter(scene=>sceneIds.has(scene.id));
   const used=new Set(beats.flatMap(beatEntities));
   for(const scene of scenes)if(scene.locationId)used.add(scene.locationId);
   const continuation=continuationAt(start);
   for(const entity of outline.entities)if(entity.kind!=="location"&&continuation&&Object.hasOwn(continuation.confirmedState,entity.id))used.add(entity.id);
   // Prior context is explicitly not a beat to shoot. Offered assets are
   // scoped to the unit's actual beats, confirmed scene, and confirmed state.
   const carry=beats.flatMap(b=>inherited.has(b.id)?[{beatId:b.id,facts:inherited.get(b.id)!}]:[]);
   const unit:DirectorUnitContext={version:1,parentOutlineHash:outlineHash,parentPlanId:planId,start,end,
    ...(carry.length?{inherited:carry}:{}),...(continuation?{continuation}:{})};
   request=compileDirectorRequest({...base,outline:{...outline,beats,scenes,entities:outline.entities.filter(entity=>used.has(entity.id))},
    selectedReferences:selectedReferences.filter(ref=>used.has(ref.entityId)),planId:planId+":unit:"+start+":"+end,unit});
  }
  return {start,end,request,inputBytes:directorJsonBytes(request.job),replySkeletonBytes:replySkeleton(request)};
 }
 const fits=(unit:DirectorUnit)=>unit.end-unit.start<=bounds.maxBeats&&unit.inputBytes<=bounds.maxInputBytes&&unit.replySkeletonBytes<=bounds.maxReplyBytes;
 if(!outline.beats.length)throw Error("没有已确认节拍。");
 if(outline.beats.length<=bounds.maxBeats){
  const whole=build(0,outline.beats.length,true);
  if(fits(whole))return {bounds,planId,units:[whole]};
 }
 const units:DirectorUnit[]=[];
 let pending:DirectorUnit|undefined;
 // Prefer packing whole adjacent confirmed scenes. Split only a scene which
 // cannot fit one unit, and only on an atomic beat boundary.
 for(let start=0;start<outline.beats.length;){
  let end=start+1;
  while(end<outline.beats.length&&outline.beats[end]!.sceneId===outline.beats[start]!.sceneId)end++;
  if(end-(pending?.start??start)<=bounds.maxBeats){
   const combined=build(pending?.start??start,end);
   if(fits(combined)){pending=combined;start=end;continue;}
  }
  if(pending){units.push(pending);pending=undefined;}
  for(let cursor=start;cursor<end;){
   const one=build(cursor,cursor+1);
   if(!fits(one))throw Error("单个已确认节拍及必要上下文超过本地请求预算；请人工拆分节拍，不截断原文或对白。");
   let best=one;
   for(let stop=cursor+2;stop<=Math.min(end,cursor+bounds.maxBeats);stop++){
    const test=build(cursor,stop);
    if(!fits(test))break;best=test;
   }
   if(best.end<end)units.push(best);else pending=best;
   cursor=best.end;
  }
  start=end;
 }
 if(pending)units.push(pending);
 return {bounds,planId,units};
}

