import {z} from "zod";
import {boundWriter,propPlan} from "../stage/prop-rehearsal";
import type {Snapshot} from "./contracts";
import type {DirectorShot} from "../film";
import type {Transfer} from "../media/handoff-signal";
import {frameBox,planHandoff,type HandoffTrack,type HandoffDraft} from "../media/handoff-cut";

export function handoffIntent(snapshot:Snapshot,shot:DirectorShot){
  const bound=boundWriter(snapshot,shot);
  if(!bound)return;
  const plan=propPlan(bound.draft,bound.index);
  const {start,end,action,camera,withhold}=plan.shot;
  if(!plan.gestures.offer||!plan.gestures.receive)return;
  const candidates=plan.items.filter(i=>!i.provisional&&i.holderIn&&i.holderOut&&i.holderIn!==i.holderOut&&
    plan.shot.cast.includes(i.holderIn)&&plan.shot.cast.includes(i.holderOut));
  if(candidates.length!==1)return;
  const item=candidates[0]!;
  // Only use a stated screen side for the named receiver. A left hand is not screen left.
  const sides=new Set<string>();
  for(const line of [start,end,camera,action]){
    for(const clause of line.split(/[，。；,;]/u)){
      if(!clause.includes(item.holderOut)||clause.includes(item.holderIn)||/不在|禁止|不可|画外/u.test(clause))continue;
      for(const m of clause.matchAll(/画([左右])(?!外)/gu))sides.add(m[1]!);
    }
  }
  const transfer:Transfer|undefined=sides.size===1?{receiver:sides.has("左")?"left":"right",item:item.name}:undefined;
  return {transfer,guide:{start,end,action,withhold,item:item.name,from:item.holderIn,to:item.holderOut}};
}

const coord=z.number().min(0).max(1);
const id=z.string().min(1).max(64);
export const transferOpinion=z.object({
  contact:id,supported:id,risk:id,listener:id,detailX:coord,detailY:coord,listenerX:coord,listenerY:coord,
  riskDescription:z.string().min(1).max(300).refine(s=>!!s.trim()),
}).strict();
export type TransferOpinion=z.infer<typeof transferOpinion>;
export function transferSchema(ids:string[]){
  const ref={type:"string",enum:ids},pos={type:"number",minimum:0,maximum:1};
  const properties={contact:ref,supported:ref,risk:ref,listener:ref,
    detailX:pos,detailY:pos,listenerX:pos,listenerY:pos,riskDescription:{type:"string"}};
  return {anyOf:[{type:"null"},{type:"object",additionalProperties:false,properties,required:Object.keys(properties)}]};
}

type Evidence={source:number;id:string;frame:number};
export function reviewedDraft(track:HandoffTrack & {speechStart:number|null},review:TransferOpinion,
  observations:readonly {frameId:string}[],images:readonly Evidence[],localRisk?:number|null):HandoffDraft{
  const get=(key:string)=>{
    const found=images.find(i=>i.source===1&&i.id===key);
    if(!found||!observations.some(o=>o.frameId===key))throw Error("须在本镜观察中逐帧指出接触、承接、疑点和接收者。");
    return found.frame;
  };
  const from=get(review.contact),supported=get(review.supported);
  const risk=get(review.risk),listener=get(review.listener);
  const avoid=Math.min(localRisk??risk,risk);
  if(from>=supported||supported>=avoid||listener<risk||listener>=track.frames)
    throw Error("托住之前已出现疑点，或未见同期反应。保留原片，不以裁切掩盖交接。");
  const margin=Math.max(1,Math.round(track.fps*.12));
  const a=Math.min(track.speechStart??0,Math.max(0,from-margin));
  const b=Math.max(supported+1,avoid-Math.ceil(.2*track.fps));
  const draft={revealEnd:a<track.fps*.25?0:a,reactionStart:b,protectFrom:from,protectTo:supported+1,riskFrom:avoid,
    detail:frameBox(track,.5,review.detailX,review.detailY),listener:frameBox(track,.625,review.listenerX,review.listenerY)};
  planHandoff(track,draft);
  return draft;
}
