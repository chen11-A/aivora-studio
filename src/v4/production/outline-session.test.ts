import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createProject, openProject, type ProjectCommand, type ProjectRepository } from "../core";
import { importMedia, type MediaTools } from "../media";
import { DispatchLedger, type ModelCapability, type PreparedRequest } from "../providers";
import { sourceHash } from "../story";
import type { OutlineResponse } from "../story/schema";
import type { TimelineDocument } from "../timeline";
import { WorkerExtras } from "../app/worker-extras";
import type { ExtraWorkerRequest } from "../app/extra-contracts";
import type { OutlineAuthority,OutlinePreparedReview } from "./outline-session";

const first="甲与乙在门边🌉。\r\n甲：走吧。",blank="\r\n \r\n",last="甲与乙在门边回头。\r\n低声说再见";
const text=first+blank+last,boundaries=[first.length,first.length+blank.length,text.length];
const tools:MediaTools={ffmpegPath:process.env.AIVORA_V4_FFMPEG??"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE??"ffprobe"};
const timeline:TimelineDocument={version:1,frameRate:{num:30,den:1},width:320,height:180,audioMode:"native",tracks:[]};
type Repo=ProjectRepository<TimelineDocument>;
type Provider="google"|"openai";
type PromptData={requestId:string;scriptRevision:string;sourceHash:string;chunkId:string;sourceStart:number;sourceEnd:number;sourceText:string;
  knownEntities:{id:string;kind:string;name:string}[];continuationScene?:{id:string;episodeId:string;title:string;locationId:string};provisionalCatalog?:boolean};
const edit=(repo:Repo,command:ProjectCommand<TimelineDocument>)=>repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
const cap=(provider:Provider):ModelCapability=>({scope:{provider,accountId:"fixture-account",credentialRevision:"1",billingScope:"fixture-grant",remoteProjectId:"fixture-project",
 model:"fixture-model",modelVersion:"fixture-model",apiVersion:provider==="google"?"v1beta":"v1"},task:"director",sourceUrl:"https://example.test/fixture",checkedAt:0,expiresAt:5000,status:"verified"});
const envelope=(provider:Provider,value:OutlineResponse)=>provider==="google"?
 Response.json({responseId:"response-"+value.chunkId,modelVersion:"fixture-model",candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify(value)}]}}]}):
 Response.json({id:"response-"+value.chunkId,model:"fixture-model",status:"completed",output:[{type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:JSON.stringify(value)}]}]});
const promptData=(provider:Provider,body:string):PromptData=>{
 const request=JSON.parse(body);
 const prompt=provider==="google"?request.contents[0].parts[0].text:request.input[0].content[0].text;
 if(provider==="openai")expect(request.store).toBe(false);
 return JSON.parse(prompt.split("\n").at(-1));
};
function captured(data:PromptData):OutlineResponse{
 const quote=(value:string,startAt=0)=>{
  const index=data.sourceText.indexOf(value,startAt);
  if(index<0)throw Error("fixture quote absent");
  return {start:data.sourceStart+index,end:data.sourceStart+index+value.length,quote:value};
 };
 const entities=[{id:"a",kind:"character" as const,name:"甲"},{id:"b",kind:"character" as const,name:"乙"},{id:"door",kind:"location" as const,name:"门边"}]
  .filter(entity=>!data.knownEntities.some(e=>e.id===entity.id)&&data.sourceText.includes(entity.name))
  .map(entity=>({...entity,evidence:quote(entity.name)}));
 const lines=data.sourceText.split(/\r?\n/u).filter(line=>line.trim());
 const beats=lines.map(line=>{
  const evidence=quote(line);
  const explicit=line.startsWith("甲："),ambiguous=line.startsWith("低声说");
  return {id:"beat-"+evidence.start,sceneId:"s",kind:explicit||ambiguous?"dialogue" as const:"action" as const,
   text:explicit?line.slice(2):ambiguous?"再见":line,evidence,speakerId:explicit||ambiguous?"a":null,
   speakerEvidence:explicit?quote("甲",evidence.start-data.sourceStart):null,characterIds:explicit||ambiguous?["a"]:["a","b"],props:[]};
 });
 return {requestId:data.requestId,scriptRevision:data.scriptRevision,sourceHash:data.sourceHash,chunkId:data.chunkId,entities,
  scenes:[{id:"s",episodeId:"ep",title:"门边",locationId:"door"}],beats,
  proposedExpansions:beats.filter(b=>b.kind==="action").map(b=>({beatId:b.id,kind:"camera",description:"保留空间建立，候选建议"}))};
}
function setup(provider:Provider,script=text){
 const root=mkdtempSync(join(tmpdir(),"v4-outline-session-")),dir=join(root,"project");
 let repo=createProject(dir,{title:"synthetic",scriptText:script,timeline,episodes:[{id:"ep",title:"第一集"}]});
 const ledger=new DispatchLedger(join(root,"global.sqlite")),capability=cap(provider);
 const state={approved:new Set<string>(),proof:true,available:100,bound:10,changeCapability:false};
 const credential=vi.fn(()=> "fixture-secret-not-real");
 const requestBodies:PreparedRequest[]=[];
 let transform=async(data:PromptData)=>captured(data);
 const transport=vi.fn(async(url:string,init:RequestInit)=>{
  expect(url).toBe(provider==="google"?"https://generativelanguage.googleapis.com/v1beta/models/fixture-model:generateContent":"https://api.openai.com/v1/responses");
  expect(init.redirect).toBe("error");expect(init.method).toBe("POST");
  return envelope(provider,await transform(promptData(provider,String(init.body))));
 });
 const authority:OutlineAuthority={currentCapability:()=>capability,now:()=>1000,dependencies:(request,preparationId)=>{
  requestBodies.push(request);
  return {ledger,currentCapability:()=>state.changeCapability?{...capability,scope:{...capability.scope,credentialRevision:"changed"}}:capability,
   approval:state.approved.has(preparationId)?{requestId:request.id,maxMicrosUsd:state.bound,expiresAt:2000}:null,
   verifyCreditOnly:()=>state.proof?{requestId:request.id,billingScope:request.scope.billingScope,funding:"provider-enforced-credits-only",
     proofId:"fixture-"+request.id,availableMicrosUsd:state.available,boundMicrosUsd:state.bound,expiresAt:2000}:null,
   resolveCredential:credential,transport,timeoutMs:3000,now:()=>1000};
 }};
 const extras=new WorkerExtras(authority);
 const at=()=>({projectId:repo.snapshot().project.id,revision:repo.snapshot().revision});
 const call=(request:ExtraWorkerRequest,signal?:AbortSignal,target=extras)=>target.execute(request,{repo,directory:dir,snapshot:repo.snapshot(),tools,signal});
 async function approve(target=extras){
  const segments=await call({kind:"storySegments",...at(),boundaries},undefined,target);
  if(segments.kind!=="storySegments")throw Error("fixture segmentation");
  const approved=await call({kind:"approveStorySegments",...at(),boundaries,sourceHash:segments.manifest.sourceHash,chunkIds:segments.manifest.chunks.map(c=>c.id)},undefined,target);
  if(approved.kind!=="storyApproved")throw Error("fixture approval");
  return approved;
 }
 async function preview(approvalId:string,chunkId:string,target=extras){
  const result=await call({kind:"previewOutlineRequest",...at(),approvalId,chunkId},undefined,target);
  if(result.kind!=="outlineRequestPreview")throw Error("fixture preview");
  return result;
 }
 const dispatch=(approvalId:string,prepared:Pick<OutlinePreparedReview,"requestId"|"preparationId">,signal?:AbortSignal,target=extras)=>call({kind:"dispatchOutlineChunk",...at(),approvalId,requestId:prepared.requestId,preparationId:prepared.preparationId},signal,target);
 const confirm=(approvalId:string,candidateId:string,confirmations:{beatId:string;speakerId:string}[])=>call({kind:"confirmOutlineCandidate",...at(),approvalId,candidateId,confirmations});
 return {root,dir,ledger,get repo(){return repo;},extras,authority,state,credential,transport,requestBodies,at,call,approve,preview,dispatch,confirm,
  transform(fn:typeof transform){transform=fn;},reopen(){repo.close();repo=openProject(dir);extras.reset();},
  close(){repo.close();ledger.close();rmSync(root,{recursive:true,force:true});}};
}
async function existingProduction(f:ReturnType<typeof setup>){
 // Actual managed silent video and PCM source, not a generated musical or private asset.
 const video=join(f.root,"original.mp4"),audio=join(f.root,"voice.wav");
 execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","color=blue:s=320x180:r=30:d=1","-c:v","libx264","-threads","1",video]);
 execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","anullsrc=r=48000:cl=mono","-t","1","-c:a","pcm_s16le",audio]);
 const inputs=await Promise.all([importMedia(video,f.dir,tools),importMedia(audio,f.dir,tools)]);
 for(const {id,kind,name,relativePath,sha256,byteLength,durationTick} of inputs)edit(f.repo,{type:"addAsset",asset:{id,kind,name,relativePath,sha256,byteLength,durationTick}});
 const scriptRevision=f.repo.snapshot().film.scriptRevision;
 edit(f.repo,{type:"setFilmOutline",outline:{id:"old-outline",scriptRevision,scenes:[{id:"old-scene",episodeId:"ep",title:"旧场次"}],entities:[],
  beats:[{id:"old-beat",sceneId:"old-scene",kind:"action",text,sourceStart:0,sourceEnd:text.length}]}});
 edit(f.repo,{type:"addDirectorProposal",proposal:{id:"old-proposal",outlineId:"old-outline",scriptRevision,
  shots:[{id:"old-shot",sceneId:"old-scene",title:"旧镜头",durationTick:240000,beatIds:["old-beat"],lines:[],referenceEntityIds:[]}]}});
 edit(f.repo,{type:"adoptDirectorProposal",proposalId:"old-proposal"});
 edit(f.repo,{type:"addShotTake",take:{id:"old-take",shotId:"old-shot",assetId:inputs[0]!.id,scriptRevision,outlineId:"old-outline",
  proposalId:"old-proposal",sourceInTick:0,sourceOutTick:240000,referenceCandidateIds:[]}});
 edit(f.repo,{type:"adoptShotTake",takeId:"old-take",timeline:{...timeline,audioMode:"tracks",tracks:[
  {id:"v",kind:"video",clips:[{id:"placed",shotId:"old-shot",takeId:"old-take",assetId:inputs[0]!.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:0}]},
  {id:"voice",kind:"audio",clips:[{id:"voice-clip",assetId:inputs[1]!.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:0,audioRole:"dialogue",gain:1}]}
 ]}});
 edit(f.repo,{type:"setShotLock",shotId:"old-shot",locked:true});
 return inputs.map(asset=>({id:asset.id,bytes:readFileSync(f.repo.resolveAssetPath(asset.id)),sha256:asset.sha256}));
}
describe("F02 actual WorkerExtras outline session; no real network",()=>{
 it("packaged composition retains local preview and rejects crafted dispatch/confirm requests before any provider authority",async()=>{
  const f=setup("google"),offline=new WorkerExtras();
  try{
   const before=f.repo.snapshot(),a=await f.approve(offline),id=a.approved.scope.approvalId;
   const p=await f.preview(id,a.progress.nextChunkId!,offline);
   expect(p.prepared).toBeUndefined();expect(p.request.data.sourceText).toBe(first);
   await expect(f.dispatch(id,{requestId:p.request.requestId,preparationId:"forged"},undefined,offline)).rejects.toThrow("赠金-only");
   await expect(f.call({kind:"confirmOutlineCandidate",...f.at(),approvalId:id,candidateId:"forged",confirmations:[]},undefined,offline)).rejects.toThrow("完整");
   expect(f.repo.snapshot()).toEqual(before);expect(f.credential).not.toHaveBeenCalled();expect(f.transport).not.toHaveBeenCalled();expect(f.requestBodies).toEqual([]);
  }finally{f.close();}
 });
 for(const provider of ["google","openai"] as const)it(provider+": exact each authorized chunk, whitespace locally, provisional catalog and scene, no write before explicit complete candidate",async()=>{
  const f=setup(provider);
  try{
   const files=await existingProduction(f),before=f.repo.snapshot(),a=await f.approve(),id=a.approved.scope.approvalId;
   expect(a.approved.chunks.map(c=>text.slice(c.start,c.end)).join("")).toBe(text);
   expect(a.approved.sourceHash).toBe(sourceHash(text));
   const [one,empty,two]=a.approved.chunks;
   const early=await f.preview(id,two!.id);expect(early.prepared).toBeUndefined();
   const p=await f.preview(id,one!.id),request=p.prepared!;
   expect(request).toBeDefined();expect(p.request.data.sourceText).toBe(first);expect(p.request.job.prompt).not.toContain("低声说再见");
   expect((await f.preview(id,one!.id)).prepared).toEqual(request);
   await expect(f.dispatch(id,{requestId:p.request.requestId,preparationId:"forged"})).rejects.toThrow("当前准备");
   await expect(f.dispatch(id,request)).rejects.toThrow("授权");
   f.state.approved.add(request.preparationId);f.state.proof=false;
   await expect(f.dispatch(id,request)).rejects.toThrow("赠金");
   f.state.proof=true;f.state.changeCapability=true;
   await expect(f.dispatch(id,request)).rejects.toThrow("账户");
   f.state.changeCapability=false;
   const stop=new AbortController();stop.abort();
   await expect(f.dispatch(id,request,stop.signal)).rejects.toThrow("取消");
   expect(f.credential).not.toHaveBeenCalled();expect(f.transport).not.toHaveBeenCalled();expect(f.ledger.find(request.requestId)).toBeUndefined();
   const r1=await f.dispatch(id,request);
   if(r1.kind!=="outlineProgress")throw Error("fixture progress");
   expect(r1.progress.completedChunkIds).toEqual([one!.id,empty!.id]);expect(r1.progress.nextChunkId).toBe(two!.id);expect(r1.progress.candidate).toBeUndefined();
   expect(f.ledger.find(request.requestId)?.state).toBe("candidate");expect(f.repo.snapshot()).toEqual(before);
   await expect(f.dispatch(id,request)).rejects.toThrow("不能重复");
   const p2=await f.preview(id,two!.id),request2=p2.prepared!;
   expect(p2.request.data.sourceText).toBe(last);expect(p2.request.data.provisionalCatalog).toBe(true);
   expect(p2.request.data.knownEntities.map(e=>e.id)).toEqual(["a","b","door"]);expect(p2.request.data.continuationScene).toEqual({id:"s",episodeId:"ep",title:"门边",locationId:"door"});
   expect(p2.request.job.prompt).not.toContain("走吧。");expect(request2.requestId).not.toBe(request.requestId);
   await expect(f.dispatch(id,request2)).rejects.toThrow("授权");
   expect(f.transport).toHaveBeenCalledTimes(1);expect(f.credential).toHaveBeenCalledTimes(1);
   f.state.approved.add(request2.preparationId);
   const r2=await f.dispatch(id,request2);
   if(r2.kind!=="outlineProgress"||!r2.progress.candidate)throw Error("fixture candidate");
   const candidate=r2.progress.candidate;
   expect(r2.progress.completedChunkIds).toEqual(a.approved.chunks.map(c=>c.id));
   expect(candidate.value.outline.scenes).toHaveLength(1);expect(candidate.value.outline.entities.map(e=>e.id)).toEqual(["a","b","door"]);
   expect(candidate.value.outline.beats.at(-1)?.sourceEnd).toBe(text.length);expect(candidate.value.outline.beats.at(-1)?.text).toBe("再见");
   expect(candidate.value.speakerReviews).toHaveLength(1);expect(candidate.value.proposedExpansions).toHaveLength(2);
   expect(f.repo.snapshot()).toEqual(before);
   const body1=String(f.transport.mock.calls[0]![1].body),body2=String(f.transport.mock.calls[1]![1].body);
   expect(sourceHash(body1)).toBe(request.bodySha256);expect(sourceHash(body2)).toBe(request2.bodySha256);
   expect(promptData(provider,body1).sourceText).toBe(first);expect(promptData(provider,body2).sourceText).toBe(last);
   expect(f.transport).toHaveBeenCalledTimes(2);expect(f.ledger.find(request2.requestId)?.state).toBe("candidate");
   await expect(f.confirm(id,"wrong-candidate",[])).rejects.toThrow("完整");
   await expect(f.confirm(id,candidate.id,[])).rejects.toThrow("说话人");
   expect(f.repo.snapshot()).toEqual(before);
   const reviewed=[{beatId:candidate.value.speakerReviews[0]!.beatId,speakerId:"b"}];
   const confirmed=await f.confirm(id,candidate.id,reviewed);
   if(confirmed.kind!=="project")throw Error("fixture confirmation");
   expect(confirmed.snapshot.revision).toBe(before.revision+1);
   expect(confirmed.snapshot.film.outline?.beats.at(-1)?.speakerId).toBe("b");
   expect(confirmed.snapshot.film.previousOutlines).toContainEqual(before.film.outline);
   expect(confirmed.snapshot.film.proposals).toEqual(before.film.proposals);
   expect(confirmed.snapshot.timeline).toEqual(before.timeline);expect(confirmed.snapshot.production).toEqual(before.production);
   expect(confirmed.snapshot.assets).toEqual(before.assets);expect(confirmed.snapshot.project.scriptText).toBe(text);
   await expect(f.confirm(id,candidate.id,reviewed)).rejects.toThrow("修订");
   f.reopen();expect(f.repo.snapshot().film.outline?.beats.at(-1)?.speakerId).toBe("b");
   expect(f.repo.snapshot().timeline).toEqual(before.timeline);
   expect(await f.repo.verifyAssets()).toEqual([]);
   for(const file of files)expect(readFileSync(f.repo.resolveAssetPath(file.id))).toEqual(file.bytes);
   f.repo.undo(f.repo.snapshot().revision,"undo-confirm");expect(f.repo.snapshot().film.outline).toEqual(before.film.outline);
   expect(f.repo.snapshot().timeline).toEqual(before.timeline);expect(f.repo.snapshot().production).toEqual(before.production);
  }finally{f.close();}
 },30000);
 for(const fault of ["omission","wrong-scope","scene-conflict","identity-conflict","duplicate-beat","budget","late-edit","cancel","targeted-cancel","reset"] as const)it(fault+": no partial or stale adoption / no implicit retry",async()=>{
  const f=setup("google");
  try{
   const before=f.repo.snapshot(),a=await f.approve(),id=a.approved.scope.approvalId,one=a.progress.nextChunkId!;
   const p=await f.preview(id,one),request=p.prepared!;
   f.state.approved.add(request.preparationId);
   const first=await f.dispatch(id,request);
   if(first.kind!=="outlineProgress")throw Error("fixture progress");
   const next=await f.preview(id,first.progress.nextChunkId!),q=next.prepared!;
   f.state.approved.add(q.preparationId);
   let release:()=>void=()=>{},entered:()=>void=()=>{};
   const started=new Promise<void>(resolve=>entered=resolve),paused=new Promise<void>(resolve=>release=resolve);
   const controller=new AbortController();
   const firstBeat="beat-0";
   f.transform(async data=>{
    const result=captured(data);
    if(fault==="omission")result.beats.pop();
    if(fault==="wrong-scope")result.chunkId="old-chunk";
    if(fault==="scene-conflict")result.scenes[0]!.title="冲突场次";
    if(fault==="identity-conflict"){
     result.entities.push({id:"different-a",kind:"character",name:"甲",evidence:{start:data.sourceStart,end:data.sourceStart+1,quote:"甲"}});
    }
    if(fault==="duplicate-beat")result.beats[0]!.id=firstBeat;
    if(fault==="late-edit")edit(f.repo,{type:"editScript",scriptText:text+"新稿"});
    if(fault==="cancel"||fault==="targeted-cancel"||fault==="reset"){entered();await paused;}
    return result;
   });
   if(fault==="budget")f.state.available=15;
   const task=f.dispatch(id,q,controller.signal);
   const rejected=expect(task).rejects.toThrow();
   if(fault==="cancel"||fault==="targeted-cancel"||fault==="reset"){
    await started;
    await expect(f.dispatch(id,q)).rejects.toThrow("不能重复");
    if(fault==="reset")f.extras.reset();else if(fault==="targeted-cancel"){
      await expect(f.call({kind:"cancelOutlineChunk",...f.at(),approvalId:id,requestId:"wrong",preparationId:"wrong"})).rejects.toThrow("匹配");
      expect(await f.call({kind:"cancelOutlineChunk",...f.at(),approvalId:id,requestId:q.requestId,preparationId:q.preparationId})).toEqual({kind:"cancelled"});
    }else controller.abort();
    release();
   }
   await rejected;
   const after=f.repo.snapshot();
   if(fault!=="late-edit")expect(after).toEqual(before);else{
    expect(after.project.scriptText).toBe(text+"新稿");expect(after.film.outline).toBeUndefined();
   }
   expect(f.transport).toHaveBeenCalledTimes(fault==="budget"?1:2);
   if(fault!=="budget")expect(f.ledger.find(q.requestId)).toBeDefined();
   if(fault!=="late-edit"&&fault!=="reset"){
    await expect(f.confirm(id,"not-complete",[])).rejects.toThrow("完整");
    if(fault!=="budget"){
     const diagnostic=await f.preview(id,first.progress.nextChunkId!);
     expect(diagnostic.prepared).toBeUndefined();
    }
   }
   expect(after.timeline).toEqual(before.timeline);expect(after.assets).toEqual(before.assets);
  }finally{f.close();}
 });
 it("actual default long-source sequence preserves every range and refuses complete stale candidate confirmation",async()=>{
  const long="# 第一章 门边\r\n"+"甲🌉过桥。".repeat(2500)+"\r\n第二章 门边\r\n"+"甲转身。".repeat(2200)+"未标点末句";
  const f=setup("google",long);
  try{
   const original=f.repo.snapshot();
   const manifest=await f.call({kind:"storySegments",...f.at()});
   if(manifest.kind!=="storySegments")throw Error("fixture long manifest");
   expect(manifest.manifest.chunks.length).toBeGreaterThan(2);
   const a=await f.call({kind:"approveStorySegments",...f.at(),sourceHash:manifest.manifest.sourceHash,chunkIds:manifest.manifest.chunks.map(c=>c.id)});
   if(a.kind!=="storyApproved")throw Error("fixture long approval");
   f.transform(async data=>{
    const quote={start:data.sourceStart,end:data.sourceEnd,quote:data.sourceText};
    const entities=data.knownEntities.length?[]:[{id:"a",kind:"character" as const,name:"甲",
      evidence:{start:data.sourceStart+data.sourceText.indexOf("甲"),end:data.sourceStart+data.sourceText.indexOf("甲")+1,quote:"甲"}}];
    return {requestId:data.requestId,scriptRevision:data.scriptRevision,sourceHash:data.sourceHash,chunkId:data.chunkId,
     entities,scenes:[{id:"s",episodeId:"ep",title:"门边",locationId:null}],
     beats:[{id:"long-"+data.sourceStart,sceneId:"s",kind:"action",text:data.sourceText,evidence:quote,speakerId:null,speakerEvidence:null,characterIds:["a"],props:[]}],proposedExpansions:[]};
   });
   let progress=a.progress;
   while(progress.nextChunkId){
    const p=await f.preview(a.approved.scope.approvalId,progress.nextChunkId);
    f.state.approved.add(p.prepared!.preparationId);
    const next=await f.dispatch(a.approved.scope.approvalId,p.prepared!);
    if(next.kind!=="outlineProgress")throw Error("fixture long progress");
    progress=next.progress;expect(f.repo.snapshot()).toEqual(original);
   }
   expect(progress.candidate?.value.outline.beats.map(b=>long.slice(b.sourceStart,b.sourceEnd)).join("")).toBe(long);
   expect(progress.candidate?.value.outline.beats.at(-1)?.sourceEnd).toBe(long.length);
   expect(f.transport).toHaveBeenCalledTimes(manifest.manifest.chunks.length);
   edit(f.repo,{type:"editScript",scriptText:long+"新修订"});
   const changed=f.repo.snapshot();
   await expect(f.confirm(a.approved.scope.approvalId,progress.candidate!.id,[])).rejects.toThrow("修订");
   expect(f.repo.snapshot()).toEqual(changed);expect(f.repo.snapshot().film.outline).toBeUndefined();
  }finally{f.close();}
 });
 it("targeted early cancellation revokes prepared ID before a queued dispatch reaches credential resolution",async()=>{
  const f=setup("google");
  try{
   const before=f.repo.snapshot(),a=await f.approve(),id=a.approved.scope.approvalId,p=await f.preview(id,a.progress.nextChunkId!),q=p.prepared!;
   f.state.approved.add(q.preparationId);
   expect(await f.call({kind:"cancelOutlineChunk",...f.at(),approvalId:id,requestId:q.requestId,preparationId:q.preparationId})).toEqual({kind:"cancelled"});
   await expect(f.dispatch(id,q)).rejects.toThrow("当前准备");
   expect(f.credential).not.toHaveBeenCalled();expect(f.transport).not.toHaveBeenCalled();expect(f.ledger.find(q.requestId)).toBeUndefined();
   expect(f.repo.snapshot()).toEqual(before);
  }finally{f.close();}
 });
 it("cancelled local lease cannot be revived by an already-queued repeated preview of the same stable provider request",async()=>{
  const f=setup("google");
  try{
   const before=f.repo.snapshot(),a=await f.approve(),id=a.approved.scope.approvalId,chunkId=a.progress.nextChunkId!;
   const p=await f.preview(id,chunkId),old=p.prepared!;
   f.state.approved.add(old.preparationId);
   // Exact independently reproduced queue ordering: both were queued behind
   // another operation BEFORE targeted cancel bypassed the Worker mutation queue.
   let release!:()=>void;
   const barrier=new Promise<void>(resolve=>release=resolve);
   const queuedPreview=barrier.then(()=>f.preview(id,chunkId));
   const queuedDispatch=queuedPreview.then(()=>f.dispatch(id,old));
   const rejected=expect(queuedDispatch).rejects.toThrow("当前准备");
   expect(await f.call({kind:"cancelOutlineChunk",...f.at(),approvalId:id,requestId:old.requestId,preparationId:old.preparationId})).toEqual({kind:"cancelled"});
   expect(f.credential).not.toHaveBeenCalled();expect(f.transport).not.toHaveBeenCalled();expect(f.ledger.find(old.requestId)).toBeUndefined();
   release();
   const fresh=(await queuedPreview).prepared!;
   expect(fresh.requestId).toBe(old.requestId);expect(fresh.bodySha256).toBe(old.bodySha256);
   expect(fresh.preparationId).not.toBe(old.preparationId);
   await rejected;
   expect(f.credential).not.toHaveBeenCalled();expect(f.transport).not.toHaveBeenCalled();expect(f.ledger.find(old.requestId)).toBeUndefined();
   expect(f.repo.snapshot()).toEqual(before);
   // A stale cancellation cannot target the newly prepared local lease either.
   await expect(f.call({kind:"cancelOutlineChunk",...f.at(),approvalId:id,requestId:old.requestId,preparationId:old.preparationId})).rejects.toThrow("匹配");
   // A new explicit preparation and a fresh backend authorization are both
   // required. Approval of only the old lease does not authorize this body.
   const explicit=(await f.preview(id,chunkId)).prepared!;
   expect(explicit).toEqual(fresh);
   await expect(f.dispatch(id,explicit)).rejects.toThrow("授权");
   expect(f.credential).not.toHaveBeenCalled();expect(f.transport).not.toHaveBeenCalled();
   f.state.approved.add(explicit.preparationId);
   expect((await f.dispatch(id,explicit)).kind).toBe("outlineProgress");
   expect(f.credential).toHaveBeenCalledTimes(1);expect(f.transport).toHaveBeenCalledTimes(1);
   expect(f.ledger.find(old.requestId)?.state).toBe("candidate");
   await expect(f.dispatch(id,old)).rejects.toThrow("当前准备");
   await expect(f.dispatch(id,explicit)).rejects.toThrow("当前准备");
   expect(f.repo.snapshot()).toEqual(before);
  }finally{f.close();}
 });
 it("same approved source session cannot regenerate a previously recorded request after Worker reset/reopen",async()=>{
  const f=setup("openai");
  try{
   const before=f.repo.snapshot(),a=await f.approve(),id=a.approved.scope.approvalId,p=await f.preview(id,a.progress.nextChunkId!);
   f.state.approved.add(p.prepared!.preparationId);await f.dispatch(id,p.prepared!);
   f.reopen();
   const b=await f.approve(),q=await f.preview(b.approved.scope.approvalId,b.progress.nextChunkId!);
   expect(q.prepared?.requestId).toBe(p.prepared?.requestId);expect(q.prepared?.preparationId).not.toBe(p.prepared?.preparationId);
   await expect(f.dispatch(id,p.prepared!)).rejects.toThrow("当前准备");
   f.state.approved.add(q.prepared!.preparationId);await expect(f.dispatch(id,q.prepared!)).rejects.toThrow("账本");
   expect(f.transport).toHaveBeenCalledTimes(1);expect(f.credential).toHaveBeenCalledTimes(1);expect(f.repo.snapshot()).toEqual(before);
  }finally{f.close();}
 });
});
