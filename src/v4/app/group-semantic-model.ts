import {createHash} from "node:crypto";
import {currentDirectorProposal,currentOutline} from "../film";
import type {Snapshot} from "./contracts";
import {groupShotOptions} from "./shot-group";
import {GROUP_SEMANTIC_LIMITS as limits,type GroupSemanticRequest,type SemanticFinding,type SemanticOrderConflict,type SemanticSample,type SemanticTarget} from "./group-semantic-contract";

export const semanticDigest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function semanticTargets(snapshot:Snapshot,request:GroupSemanticRequest){
 const proposal=currentDirectorProposal(snapshot.film),outline=currentOutline(snapshot.film);
 if(!proposal)throw Error("先确认当前导演计划。");
 const options=groupShotOptions(snapshot);
 if(!Array.isArray(request.shotIds)||request.shotIds.length<2||request.shotIds.length>limits.shots)throw Error("请选择2–6个当前导演镜头。");
 const targets:SemanticTarget[]=[];let previous=-1;
 const entityName=(id:string)=>outline.entities.find(e=>e.id===id)?.name??"未确认";
 for(const id of request.shotIds){
  const index=options.findIndex(s=>s.id===id);
  if(index<=previous)throw Error("目标镜头必须属于当前分集，按确认顺序且不重复。");
  previous=index;const shot=options[index]!;
  const scene=outline.scenes.find(s=>s.id===shot.sceneId);
  for(const beatId of shot.beatIds){
   const beat=outline.beats.find(b=>b.id===beatId&&b.sceneId===shot.sceneId);
   if(!beat)throw Error("导演镜头缺少当前确认节拍。");
   const states=(state:Record<string,string>|undefined)=>Object.entries(state??{}).map(([key,value])=>entityName(key)+":"+value).join("、");
   const description=[scene?.title,scene?.locationId?entityName(scene.locationId):"",...(beat.characterIds??[]).map(entityName),...(beat.props??[]).map(entityName),...(shot.referenceEntityIds??[]).map(id=>"计划参考（无图）:"+entityName(id)),states(beat.stateBefore),states(beat.stateAfter)].filter(Boolean).join("；");
   targets.push({key:"B"+(targets.length+1),shotId:id,beatId,shotTitle:shot.title,kind:beat.kind,text:beat.text,description});
  }
 }
 if(targets.length>limits.targets||!targets.some(t=>t.kind==="action"))throw Error("每次至多12个确认节拍，且须包含可见动作；纯对白不能通过无声画面核对。");
 // Bind the exact target text, confirmed proposal and planned reference metadata.
 const provenance={scriptRevision:snapshot.film.scriptRevision,outlineId:outline.id,proposalId:proposal.id,targets,shots:options.filter(s=>request.shotIds.includes(s.id)),plannedReferences:proposal.review?.shotReferences.filter(x=>request.shotIds.includes(x.shotId)),references:proposal.review?.references};
 return {...provenance,targetDigest:semanticDigest(provenance)};
}
export function semanticPrompt(targets:SemanticTarget[],samples:SemanticSample[]){
 const visual=targets.filter(t=>t.kind==="action");
 const prompt=[
  "只根据实际视频采样画面按顺序核对目标动作。无音轨；不能证明台词、音色或未提供的人物参考图身份。",
  "每相邻采样画面在模型片中间隔0.5秒，原片时距可能不同。以采样编号为证据，不推断速度或精确剪点。",
  "画面编号从0开始；每条目标独立判断，不能按剧本顺序猜片中顺序。目标文字和状态是计划，不是已发生事实。",
  "match只用于至少两个可见采样画面支持完整动作及方向。未采到、身份或方向不明用uncertain；仅可见相反证据用contradicted。后两者firstSample和lastSample均为-1，不提供范围。",
  "返回每个目标唯一一条JSON。evidence用简短中文描述实际看见的动作或不能确认的原因。",
  "目标："+JSON.stringify(visual.map(t=>({id:t.key,text:t.text,context:t.description}))),
  "真实原片采样表（编号:原帧:PTS）："+samples.map(s=>s.id+":"+s.sourceFrame+":"+s.nativePts).join("；")
 ].join("\n");
 if(Buffer.byteLength(prompt,"utf8")>limits.promptBytes)throw Error("目标和采样说明超过本地分析上下文限制；请减少镜头/节拍，不截断原文。");
 return prompt;
}
export function semanticSchema(targets:SemanticTarget[],sampleCount:number){
 const ids=targets.filter(t=>t.kind==="action").map(t=>t.key);
 return {type:"object",properties:{matches:{type:"array",minItems:ids.length,maxItems:ids.length,items:{type:"object",properties:{id:{type:"string",enum:ids},status:{type:"string",enum:["match","uncertain","contradicted"]},firstSample:{type:"integer",minimum:-1,maximum:sampleCount-1},lastSample:{type:"integer",minimum:-1,maximum:sampleCount-1},evidence:{type:"string",minLength:1,maxLength:120}},required:["id","status","firstSample","lastSample","evidence"],additionalProperties:false}}},required:["matches"],additionalProperties:false};
}
export function decodeSemanticFindings(raw:string,targets:SemanticTarget[],sampleCount:number):SemanticFinding[]{
 let value:unknown;try{value=JSON.parse(raw);}catch{throw Error("模型未返回完整结构化候选。");}
 const expected=targets.filter(t=>t.kind==="action");
 if(!value||typeof value!=="object"||Object.keys(value).length!==1||!("matches" in value)||!Array.isArray(value.matches)||value.matches.length!==expected.length)throw Error("模型候选缺少或增加目标节拍。");
 const findings=new Map<string,SemanticFinding>();
 for(const row of value.matches){
  if(!row||typeof row!=="object"||Object.keys(row).sort().join(",")!=="evidence,firstSample,id,lastSample,status"||typeof row.id!=="string"||!expected.some(t=>t.key===row.id)||findings.has(row.id)||!["match","uncertain","contradicted"].includes(row.status)||typeof row.evidence!=="string"||!row.evidence.trim()||row.evidence.length>120||!Number.isSafeInteger(row.firstSample)||!Number.isSafeInteger(row.lastSample))throw Error("模型候选含无效/重复目标或证据字段。");
  const isMatch=row.status==="match";
  if(isMatch?(row.firstSample<0||row.lastSample>=sampleCount||row.firstSample>=row.lastSample):(row.firstSample!==-1||row.lastSample!==-1))throw Error("模型候选的采样证据越界或未支持动作方向。");
  findings.set(row.id,{targetKey:row.id,status:row.status,firstSample:isMatch?row.firstSample:null,lastSample:isMatch?row.lastSample:null,evidence:row.evidence.trim()});
 }
 return targets.map(t=>t.kind==="dialogue"?{targetKey:t.key,status:"not-audio-verified",firstSample:null,lastSample:null,evidence:"未提供音轨，不核证对白。"}:findings.get(t.key)!);
}

/** The selected target order is already the confirmed director order. Never
 * force a matching chronology; disjoint reverse evidence and ambiguous
 * overlap are visible findings, not commands to reorder an intentional flashback. */
export function semanticOrderConflicts(findings:SemanticFinding[]):SemanticOrderConflict[]{
 const confirmed=findings.filter((f):f is SemanticFinding&{firstSample:number;lastSample:number}=>f.status==="match"&&f.firstSample!==null&&f.lastSample!==null);
 const conflicts:SemanticOrderConflict[]=[];
 for(let i=0;i<confirmed.length;i++)for(let j=i+1;j<confirmed.length;j++){
  const a=confirmed[i]!,b=confirmed[j]!;
  if(b.lastSample<a.firstSample)conflicts.push({expectedBefore:a.targetKey,expectedAfter:b.targetKey,kind:"reverse"});
  else if(b.firstSample<a.lastSample&&b.lastSample>=a.firstSample)conflicts.push({expectedBefore:a.targetKey,expectedAfter:b.targetKey,kind:"overlap"});
 }
 return conflicts;
}
