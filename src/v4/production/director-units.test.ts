import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {describe,it,expect,vi} from "vitest";
import {createProject,openProject,type ProjectCommand,type ProjectRepository} from "../core";
import {DirectorDraftStore} from "../core/director-draft";
import {WorkerExtras} from "../app/worker-extras";
import type {ExtraWorkerRequest} from "../app/extra-contracts";
import {DispatchLedger,type ModelCapability,type PreparedRequest} from "../providers";
import {importMedia,type MediaTools} from "../media";
import type {FilmBeat,FilmOutline,DirectorProposal} from "../film";
import {compileDirectorRequest,storyDigest,type DirectorRequestData} from "../story";
import {compileDirectorUnits,DIRECTOR_UNIT_BOUNDS,directorJsonBytes} from "../story/director-units";
import type {DirectorResponse} from "../story/schema";
import type {TimelineDocument} from "../timeline";
import type {OutlineAuthority,OutlinePreparedReview} from "./outline-session";

const tools:MediaTools={ffmpegPath:process.env.AIVORA_V4_FFMPEG??"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE??"ffprobe"};
const timeline:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},audioMode:"native",tracks:[]};
// The colon in the last utterance belongs to what 甲 says. Include the actual
// speaker and quotation marks in the source, never as part of the spoken line.
const lines=["甲拿钥匙。","下楼🚪。","别松手。","甲到街道。","终句：等等。"];
const sourceRows=lines.map((value,i)=>i===2||i===4?"甲：“"+value+"”":value),text=sourceRows.join("\r\n");
const bounds={...DIRECTOR_UNIT_BOUNDS,maxBeats:2};
type Repo=ProjectRepository<TimelineDocument>;
type Prompt=Omit<DirectorRequestData,"scope">&{requestId:string;scriptRevision:string;outlineId:string};
type Provider="google"|"openai";
const edit=(repo:Repo,command:ProjectCommand<TimelineDocument>)=>repo.execute({expectedRevision:repo.snapshot().revision,operationId:randomUUID(),command});
function outlineFor(scriptRevision:string):FilmOutline{
 const held={key:"在甲手中"},scenes=[{id:"s1",episodeId:"e",title:"楼梯",locationId:"stairs"},{id:"s2",episodeId:"e",title:"街道",locationId:"street"},{id:"s3",episodeId:"e",title:"院子",locationId:"court"}];
 return {id:"o",scriptRevision,scenes,entities:[{id:"a",kind:"character",name:"甲"},{id:"key",kind:"prop",name:"钥匙"},
  {id:"stairs",kind:"location",name:"楼梯"},{id:"street",kind:"location",name:"街道"},{id:"court",kind:"location",name:"院子"}],
  beats:lines.map((value,i):FilmBeat=>({id:"b"+(i+1),sceneId:i<3?"s1":i===3?"s2":"s3",kind:i===2||i===4?"dialogue":"action",
   text:value,sourceStart:text.indexOf(sourceRows[i]!),sourceEnd:text.indexOf(sourceRows[i]!)+sourceRows[i]!.length,
   ...(i===2||i===4?{speakerId:"a"}:{characterIds:["a"]}),...(i===0?{props:["key"],stateAfter:held}:i<3?{stateBefore:held}:{})}))};
}
function output(p:Prompt):DirectorResponse{
 return {requestId:p.requestId,scriptRevision:p.scriptRevision,outlineId:p.outlineId,planId:p.planId,
  shots:p.outline.beats.map((beat,i)=>{
   const scene=p.outline.scenes.find(scene=>scene.id===beat.sceneId)!;
   const referenceEntityIds=[...new Set([...(beat.characterIds??[]),...(beat.speakerId?[beat.speakerId]:[]),...(beat.props??[]),scene.locationId!,
    ...Object.keys(beat.stateBefore??{}),...Object.keys(beat.stateAfter??{})])];
   return {id:"same-generic-shot-"+i,sceneId:scene.id,title:beat.text,beatIds:[beat.id],durationTick:1200000,
    lines:beat.kind==="dialogue"?[{beatId:beat.id,speakerId:beat.speakerId!,text:beat.text}]:[],referenceEntityIds,
    referenceCandidateIds:referenceEntityIds.flatMap(id=>p.selectedReferences.find(ref=>ref.entityId===id)?.candidateId??[])};
  }),proposedExpansions:[{beatId:p.outline.beats[0]!.id,kind:"reaction",description:"仅建议反应，不增加事实"}]};
}
function parsePrompt(provider:Provider,body:string):Prompt{
 const json=JSON.parse(body),prompt=provider==="google"?json.contents[0].parts[0].text:json.input[0].content[0].text;
 if(provider==="openai")expect(json.store).toBe(false);
 return JSON.parse(prompt.split("\n").at(-1));
}
async function fixture(provider:Provider="google",oldMedia=false){
 const root=mkdtempSync(join(tmpdir(),"v4-director-units-")),directory=join(root,"project"),ledgerPath=join(root,"global.sqlite");
 let repo=createProject(directory,{title:"fixture",scriptText:text,timeline,episodes:[{id:"e",title:"第一集"}]}),ledger=new DispatchLedger(ledgerPath);
 const outline=outlineFor(repo.snapshot().film.scriptRevision);
 edit(repo,{type:"setFilmOutline",outline});
 const media=new Map<string,Buffer>();
 async function imported(path:string){
  const asset=await importMedia(path,directory,tools);
  edit(repo,{type:"addAsset",asset:{id:asset.id,kind:asset.kind,name:asset.name,relativePath:asset.relativePath,sha256:asset.sha256,byteLength:asset.byteLength,durationTick:asset.durationTick}});
  media.set(asset.id,readFileSync(repo.resolveAssetPath(asset.id)));return asset;
 }
 if(oldMedia){
  const old:DirectorProposal={id:"old-plan",scriptRevision:outline.scriptRevision,outlineId:outline.id,shots:
   output({requestId:"local",scriptRevision:outline.scriptRevision,outlineId:outline.id,planId:"old-plan",outline,selectedReferences:[],frameRate:timeline.frameRate,minimumBeatFrames:[]}).shots
    .map(({referenceCandidateIds:_ids,...shot},i)=>({...shot,id:"old-"+i}))};
  edit(repo,{type:"addDirectorProposal",proposal:old});edit(repo,{type:"adoptDirectorProposal",proposalId:old.id});
  const video=join(root,"old.mp4"),voice=join(root,"old.wav");
  execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","color=orange:s=320x180:r=30:d=1","-c:v","libx264","-threads","1",video]);
  execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","anullsrc=r=48000:cl=mono","-t","1","-c:a","pcm_s16le",voice]);
  const picture=await imported(video),audio=await imported(voice);
  edit(repo,{type:"addShotTake",take:{id:"old-take",shotId:"old-0",assetId:picture.id,scriptRevision:outline.scriptRevision,outlineId:outline.id,
   proposalId:old.id,sourceInTick:0,sourceOutTick:240000,referenceCandidateIds:[]}});
  edit(repo,{type:"adoptShotTake",takeId:"old-take",timeline:{...timeline,audioMode:"tracks",tracks:[
   {id:"v",kind:"video",clips:[{id:"placed",shotId:"old-0",takeId:"old-take",assetId:picture.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:0}]},
   {id:"voice",kind:"audio",clips:[{id:"old-voice",assetId:audio.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:0,audioRole:"dialogue",gain:1}]}
  ]}});edit(repo,{type:"setShotLock",shotId:"old-0",locked:true});
  for(const [id,color] of [["stairs","yellow"],["street","blue"],["court","green"],["key","cyan"],["a","red"]] as const){
   const path=join(root,id+".png");
   execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","color="+color+":s=100x100","-frames:v","1","-threads","1",path]);
   const img=await imported(path);
   edit(repo,{type:"addAssetCandidate",candidate:{id:id+"-ref",entityId:id,assetId:img.id,role:"primary",scriptRevision:outline.scriptRevision,outlineId:outline.id}});
   edit(repo,{type:"adoptAssetCandidate",candidateId:id+"-ref"});
  }
 }
 const cap:ModelCapability={scope:{provider,accountId:"fixture-account",credentialRevision:"fixture-revision",billingScope:"fixture-billing",
  remoteProjectId:"fixture-remote",model:"fixture-model",modelVersion:"fixture-model",apiVersion:provider==="google"?"v1beta":"v1"},
  task:"director",sourceUrl:"https://example.test",checkedAt:0,expiresAt:5000,status:"verified"};
 const state={leases:new Set<string>(),proof:true,verifyBounds:true,ledgerAvailable:true,nonacceptance:false,crash:false,changedRoute:false};
 let lastRequest:PreparedRequest|undefined,sequence=0;
 const secret=vi.fn(()=>{
  const draft=repo.directorDrafts().read(repo.snapshot().revision)!;
  expect(draft.units.at(-1)?.intent.requestId).toBe(lastRequest!.id);
  expect(ledger.find(lastRequest!.id)).toBeUndefined();
  if(state.crash)throw Error("fixture crash before reserve");return "fixture-secret-not-real";
 });
 let respond=async(p:Prompt)=>output(p);
 const transport=vi.fn(async(_url:string,init:RequestInit)=>{
  const exact=lastRequest!,draft=repo.directorDrafts().read(repo.snapshot().revision)!;
  expect(draft.units.at(-1)?.intent.requestId).toBe(exact.id);expect(ledger.find(exact.id)?.state).toBe("submitting");
  const value=await respond(parsePrompt(provider,String(init.body))),responseId="fixture-response-"+(++sequence);
  return provider==="google"?Response.json({responseId,modelVersion:"fixture-model",candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify(value)}]}}]}):
   Response.json({id:responseId,model:"fixture-model",status:"completed",output:[{type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:JSON.stringify(value)}]}]});
 });
 const currentCapability=()=>state.changedRoute?{...cap,scope:{...cap.scope,credentialRevision:"changed"}}:cap;
 const authority:OutlineAuthority={currentCapability,now:()=>1000,directorRecovery:{localBounds:bounds,
  ledger:()=>state.ledgerAvailable?ledger:null,verifyBounds:()=>state.verifyBounds,
  confirmNotAccepted:(_request,candidateLedger)=>state.nonacceptance&&candidateLedger===ledger},
  dependencies:(request,lease)=>{lastRequest=request;return {ledger,currentCapability,
   approval:state.leases.has(lease)?{requestId:request.id,maxMicrosUsd:10,expiresAt:2000}:null,
   verifyCreditOnly:()=>state.proof?{requestId:request.id,billingScope:request.scope.billingScope,proofId:"fixture-"+request.id,
    funding:"provider-enforced-credits-only",availableMicrosUsd:1000,boundMicrosUsd:10,expiresAt:2000}:null,
   resolveCredential:secret,transport,timeoutMs:3000,now:()=>1000};}};
 let worker=new WorkerExtras(authority);
 const identity=()=>({projectId:repo.snapshot().project.id,revision:repo.snapshot().revision});
 const call=(request:ExtraWorkerRequest,signal?:AbortSignal,target=worker)=>target.execute(request,{repo,directory,snapshot:repo.snapshot(),tools,signal});
 const preview=async(target=worker)=>{
  const result=await call({kind:"previewDirectorRequest",...identity()},undefined,target);
  if(result.kind!=="directorRequestPreview")throw Error("fixture preview");return result;
 };
 const dispatch=(p:Pick<OutlinePreparedReview,"requestId"|"preparationId">,signal?:AbortSignal)=>call({kind:"dispatchDirectorCandidate",...identity(),requestId:p.requestId,preparationId:p.preparationId},signal);
 const authorized=async(p?:OutlinePreparedReview)=>{const prepared=p??(await preview()).prepared!;state.leases.add(prepared.preparationId);return dispatch(prepared);};
 return {root,directory,media,identity,call,preview,dispatch,authorized,secret,transport,state,authority,outline,
  get repo(){return repo;},get ledger(){return ledger;},get lastRequest(){return lastRequest;},
  transform(fn:typeof respond){respond=fn;},reopen(){worker.reset();repo.close();ledger.close();repo=openProject(directory);ledger=new DispatchLedger(ledgerPath);worker=new WorkerExtras(authority);},
  replaceLedger(path:string){ledger.close();ledger=new DispatchLedger(path);},
  close(){worker.reset();repo.close();ledger.close();rmSync(root,{recursive:true,force:true});}};
}
function bytesUnchanged(f:Awaited<ReturnType<typeof fixture>>){
 for(const [id,bytes] of f.media)expect(readFileSync(f.repo.resolveAssetPath(id))).toEqual(bytes);
}
describe("bounded local director planning",()=>{
 it("preserves the exact previous small compiler path; UTF-8 and reply budgets actually bound units",()=>{
  const outline=outlineFor("script"),planId="plan",frameRate=timeline.frameRate;
  const whole=compileDirectorUnits(outline,[],frameRate,planId);
  expect(whole.units[0]!.request).toEqual(compileDirectorRequest({outline,scriptRevision:"script",planId,selectedReferences:[],frameRate,maxOutputTokens:8192}));
  const small=compileDirectorUnits(outline,[],frameRate,planId,bounds);
  expect(small.units.map(unit=>unit.request.data.outline.beats.map(beat=>beat.id))).toEqual([["b1","b2"],["b3","b4"],["b5"]]);
  const second=small.units[1]!.request.data;
  expect(second.unit?.continuation?.previousBeat.id).toBe("b2");expect(second.unit?.continuation?.confirmedState).toEqual({key:"在甲手中"});
  expect(second.outline.scenes.map(scene=>scene.id)).toEqual(["s1","s2"]);
  expect(small.units[2]!.request.data.unit?.continuation).toBeUndefined();
  const inputLimit=Math.max(...small.units.map(unit=>unit.inputBytes));
  expect(inputLimit).toBeLessThan(whole.units[0]!.inputBytes);
  const byInput=compileDirectorUnits(outline,[],frameRate,planId,{...DIRECTOR_UNIT_BOUNDS,maxInputBytes:inputLimit});
  expect(byInput.units.length).toBeGreaterThan(1);
  expect(byInput.units.every(unit=>directorJsonBytes(unit.request.job)<=inputLimit)).toBe(true);
  const replyLimit=Math.max(...small.units.map(unit=>unit.replySkeletonBytes));
  expect(replyLimit).toBeLessThan(whole.units[0]!.replySkeletonBytes);
  expect(compileDirectorUnits(outline,[],frameRate,planId,{...DIRECTOR_UNIT_BOUNDS,maxReplyBytes:replyLimit}).units.length).toBeGreaterThan(1);
  const huge=structuredClone(outline);huge.beats[2]!.text="字🚪".repeat(30000);
  expect(()=>compileDirectorUnits(huge,[],frameRate,planId)).toThrow("不截断原文或对白");
 });
});
describe("bounded director through actual WorkerExtras, SQLite and fake official adapters",()=>{
 for(const provider of ["google","openai"] as const)it(provider+": verifies A after reopen, explicitly approves B/C, publishes only one complete proposal",async()=>{
  const f=await fixture(provider,true);
  try{
   const before=f.repo.snapshot(),p=await f.preview();
   expect(p.progress).toMatchObject({completed:0,total:3,next:0});expect(p.prepared).toBeDefined();
   f.state.verifyBounds=false;f.state.leases.add(p.prepared!.preparationId);
   await expect(f.dispatch(p.prepared!)).rejects.toThrow("上下文");expect(f.secret).not.toHaveBeenCalled();
   f.state.verifyBounds=true;
   const first=await f.preview();await expect(f.dispatch(first.prepared!)).rejects.toThrow("授权");
   // The pre-send intent exists, even though authorization failed. It may
   // only be prepared again with a new lease and authoritative nonacceptance.
   expect(f.repo.snapshot()).toEqual(before);expect(f.ledger.find(first.prepared!.requestId)).toBeUndefined();
   expect((await f.preview()).progress?.blocked).toContain("未核实原请求未被受理");
   f.state.nonacceptance=true;
   const a=await f.preview();expect(a.prepared!.requestId).toBe(first.prepared!.requestId);expect(a.prepared!.preparationId).not.toBe(first.prepared!.preparationId);
   const r=await f.authorized(a.prepared);expect(r.kind).toBe("directorRequestPreview");if(r.kind!=="directorRequestPreview")throw Error("A");
   expect(r.progress).toMatchObject({completed:1,total:3,next:1});expect(r.prepared).toBeUndefined();
   expect(f.repo.snapshot()).toEqual(before);expect(f.transport).toHaveBeenCalledTimes(1);
   const aCheckpoint=f.repo.directorDrafts().read(before.revision)!.units[0]!.payload!;
   expect(f.ledger.find(a.prepared!.requestId)?.validated_payload_sha256).toBe(aCheckpoint.sha256);
   const stableLedgerId=f.ledger.identity();f.reopen();expect(f.ledger.identity()).toBe(stableLedgerId);
   const b=await f.preview();expect(b.progress?.completed).toBe(1);expect(f.transport).toHaveBeenCalledTimes(1);expect(f.secret).toHaveBeenCalledTimes(1);
   expect(b.request.data.outline.beats.map(beat=>beat.id)).toEqual(["b3","b4"]);expect(b.request.data.unit?.continuation?.confirmedState).toEqual({key:"在甲手中"});
   expect(b.request.data.selectedReferences.map(ref=>ref.candidateId)).not.toContain("court-ref");
   expect(b.prepared!.requestId).not.toBe(a.prepared!.requestId);await expect(f.dispatch(a.prepared!)).rejects.toThrow("当前后端");
   await f.authorized(b.prepared);expect(f.repo.snapshot()).toEqual(before);f.reopen();
   const c=await f.preview();expect(c.progress?.completed).toBe(2);expect(c.request.data.outline.beats.at(-1)?.text).toBe(lines.at(-1));
   expect(c.request.data.selectedReferences.map(ref=>ref.candidateId)).not.toContain("stairs-ref");
   const final=await f.authorized(c.prepared);if(final.kind!=="project")throw Error("complete");
   expect(final.snapshot.revision).toBe(before.revision+1);expect(final.snapshot.film.proposals.length).toBe(before.film.proposals.length+1);
   const candidate=final.snapshot.film.proposals.at(-1)!;
   expect(candidate.shots.flatMap(shot=>shot.beatIds)).toEqual(["b1","b2","b3","b4","b5"]);
   expect(candidate.shots.map(shot=>shot.sceneId)).toEqual(["s1","s1","s1","s2","s3"]);
   expect(candidate.shots[3]!.referenceEntityIds).not.toContain("stairs");expect(candidate.shots.at(-1)!.lines[0]!.text).toBe(lines.at(-1));
   expect(candidate.review?.preparedRequestId).toBeUndefined();
   expect(candidate.review?.unitRequests?.map(unit=>unit.preparedRequestId)).toEqual([a.prepared!.requestId,b.prepared!.requestId,c.prepared!.requestId]);
   expect(final.snapshot.film.adoptedProposalId).toBe("old-plan");expect(final.snapshot.production).toEqual(before.production);
   expect(final.snapshot.assets).toEqual(before.assets);expect(final.snapshot.timeline).toEqual(before.timeline);expect(final.snapshot.shots).toEqual(before.shots);
   bytesUnchanged(f);expect(f.transport).toHaveBeenCalledTimes(3);
   f.reopen();expect(f.repo.snapshot().film.proposals.at(-1)).toEqual(candidate);
   f.repo.undo(f.repo.snapshot().revision,"undo-complete");expect(f.repo.snapshot().film.proposals).toEqual(before.film.proposals);
   expect(f.repo.snapshot().production).toEqual(before.production);bytesUnchanged(f);
   await expect(f.call({kind:"finalizeDirectorDraft",...f.identity(),draftId:p.progress!.draftId})).rejects.toThrow("修订");
   f.repo.redo(f.repo.snapshot().revision,"redo-complete");expect(f.repo.snapshot().film.proposals.at(-1)).toEqual(candidate);
   expect(f.transport).toHaveBeenCalledTimes(3);
  }finally{f.close();}
 },30000);
 it("gappy B or old location at a confirmed street cannot publish, retry or start C",async()=>{
  for(const mode of ["gap","old-location"]){
   const f=await fixture();
   try{
    const before=f.repo.snapshot();await f.authorized();
    const b=await f.preview();f.transform(async p=>{const value=output(p);if(mode==="gap")value.shots.pop();else value.shots[1]!.referenceEntityIds.push("stairs");return value;});
    await expect(f.authorized(b.prepared)).rejects.toThrow(mode==="gap"?"业务校验":"已确认场址");
    expect(f.ledger.find(b.prepared!.requestId)).toMatchObject({state:"uncertain",validated_payload_sha256:null});f.reopen();
    const stopped=await f.preview();expect(stopped.progress).toMatchObject({completed:1,total:3});expect(stopped.progress?.blocked).toContain("不确定");
    expect(stopped.prepared).toBeUndefined();expect(f.repo.snapshot()).toEqual(before);expect(f.transport).toHaveBeenCalledTimes(2);
   }finally{f.close();}
  }
 },20000);
 it("a candidate receipt without saved payload cannot recover, even with a backup sharing the old ledger identity",async()=>{
  const f=await fixture();
  try{
   const before=f.repo.snapshot(),p=await f.preview();
   const fault=vi.spyOn(DirectorDraftStore.prototype,"recordPayload").mockImplementationOnce(()=>{throw Error("fixture lost project payload");});
   try{await expect(f.authorized(p.prepared)).rejects.toThrow("lost project payload");}finally{fault.mockRestore();}
   expect(f.ledger.find(p.prepared!.requestId)?.state).toBe("candidate");
   expect(f.repo.directorDrafts().read(before.revision)?.units[0]?.payload).toBeUndefined();
   f.reopen();expect((await f.preview()).progress?.blocked).toContain("返回内容未保存");
   const foreign=join(f.root,"foreign.sqlite");const marker=f.ledger.identity();const backup=new DispatchLedger(foreign);backup.close();
   f.replaceLedger(foreign);expect((await f.preview()).progress?.blocked).toContain("无法核对原实际账本");
   // A rollback/copy may preserve the same UUID while losing a real receipt.
   const db=new DatabaseSync(foreign);db.prepare("UPDATE provider_ledger_identity SET identity=? WHERE singleton=1").run(marker);db.close();
   expect(f.ledger.identity()).toBe(marker);expect(f.ledger.find(p.prepared!.requestId)).toBeUndefined();
   expect((await f.preview()).progress?.blocked).toContain("未核实原请求未被受理");
   expect(f.repo.snapshot()).toEqual(before);expect(f.transport).toHaveBeenCalledTimes(1);expect(f.secret).toHaveBeenCalledTimes(1);
  }finally{f.close();}
 });
 it("persisted intent before reserve and cancelled old lease require trusted fresh explicit authorization",async()=>{
  const f=await fixture();
  try{
   const before=f.repo.snapshot(),p=await f.preview();f.state.crash=true;
   await expect(f.authorized(p.prepared)).rejects.toThrow("crash before reserve");
   expect(f.repo.directorDrafts().read(before.revision)?.units[0]?.intent.requestId).toBe(p.prepared!.requestId);
   expect(f.ledger.find(p.prepared!.requestId)).toBeUndefined();expect(f.transport).not.toHaveBeenCalled();
   f.reopen();f.state.crash=false;expect((await f.preview()).progress?.blocked).toContain("未核实");
   f.state.nonacceptance=true;f.state.changedRoute=true;expect((await f.preview()).progress?.blocked).toContain("模型范围");
   f.state.changedRoute=false;const fresh=await f.preview();expect(fresh.prepared!.requestId).toBe(p.prepared!.requestId);expect(fresh.prepared!.preparationId).not.toBe(p.prepared!.preparationId);
   const old=fresh.prepared!;await f.call({kind:"cancelDirectorCandidate",...f.identity(),requestId:old.requestId,preparationId:old.preparationId});
   const newLease=(await f.preview()).prepared!;expect(newLease.preparationId).not.toBe(old.preparationId);
   f.state.leases.add(old.preparationId);await expect(f.dispatch(old)).rejects.toThrow("当前后端");
   expect(f.transport).not.toHaveBeenCalled();await f.authorized(newLease);expect(f.transport).toHaveBeenCalledTimes(1);expect(f.repo.snapshot()).toEqual(before);
  }finally{f.close();}
 });
 it("submitting and canceled in-flight late reply remain one ledger attempt, no checkpoint or public proposal",async()=>{
  const f=await fixture();
  try{
   const before=f.repo.snapshot(),p=await f.preview();let release:()=>void=()=>{};
   const barrier=new Promise<void>(resolve=>{release=resolve;});let started:()=>void=()=>{};const entered=new Promise<void>(resolve=>{started=resolve;});
   f.transform(async data=>{started();await barrier;return output(data);});
   f.state.leases.add(p.prepared!.preparationId);const controller=new AbortController();
   const pending=f.dispatch(p.prepared!,controller.signal);
   const observed=pending.catch(error=>error as Error);await entered;
   expect(f.ledger.find(p.prepared!.requestId)).toMatchObject({state:"submitting",validated_payload_sha256:null});
   const other=new WorkerExtras(f.authority);const whileRunning=await f.preview(other);expect(whileRunning.progress?.blocked).toContain("提交");
   expect(whileRunning.prepared).toBeUndefined();other.reset();controller.abort();
   expect((await observed as Error).message).toContain("取消");release();
   expect(f.ledger.find(p.prepared!.requestId)).toMatchObject({state:"uncertain",validated_payload_sha256:null});
   f.reopen();expect((await f.preview()).progress?.blocked).toContain("不确定");expect(f.repo.snapshot()).toEqual(before);expect(f.transport).toHaveBeenCalledTimes(1);
  }finally{f.close();}
 });
 it("bad checkpoint digest and unavailable ledger fail before credentials or next transport; old revision rejects old lease",async()=>{
  const f=await fixture();
  try{
   await f.authorized();f.reopen();
   const b=await f.preview();expect(b.progress?.completed).toBe(1);f.state.ledgerAvailable=false;
   const denied=await f.preview();expect(denied.progress?.blocked).toContain("无法核对");
   f.state.ledgerAvailable=true;
   // Change only a synthetic test project's stored payload after real acceptance.
   const db=new DatabaseSync(join(f.directory,"project.v4.sqlite"));
   db.prepare("UPDATE director_draft_units SET payload=json_set(payload,'$.sha256',?) WHERE ordinal=0").run("0".repeat(64));db.close();
   await expect(f.preview()).rejects.toThrow("摘要");
   const last=f.identity();edit(f.repo,{type:"renameProject",title:"new"});
   await expect(f.call({kind:"dispatchDirectorCandidate",...last,requestId:b.prepared!.requestId,preparationId:b.prepared!.preparationId})).rejects.toThrow("修订");
   expect(f.transport).toHaveBeenCalledTimes(1);expect(f.secret).toHaveBeenCalledTimes(1);
  }finally{f.close();}
 });
 it("complete checkpoint can be explicitly finalized after a lost local proposal transaction without more transport",async()=>{
  const f=await fixture();
  try{
   const before=f.repo.snapshot();await f.authorized();await f.authorized();
   const c=await f.preview(),original=f.repo.execute.bind(f.repo);
   const fault=vi.spyOn(f.repo,"execute").mockImplementationOnce(req=>{
    if(req.operationId.startsWith("director-draft:"))throw Error("fixture lost final local transaction");return original(req);
   });
   try{await expect(f.authorized(c.prepared)).rejects.toThrow("lost final local");}finally{fault.mockRestore();}
   expect(f.repo.snapshot()).toEqual(before);expect(f.transport).toHaveBeenCalledTimes(3);
   f.reopen();const complete=await f.preview();expect(complete.progress).toMatchObject({completed:3,total:3,ready:true});expect(complete.prepared).toBeUndefined();
   expect(f.repo.snapshot()).toEqual(before);
   const saved=await f.call({kind:"finalizeDirectorDraft",...f.identity(),draftId:complete.progress!.draftId});
   if(saved.kind!=="project")throw Error("fixture finalize");
   expect(saved.snapshot.film.proposals.length).toBe(before.film.proposals.length+1);
   expect(f.transport).toHaveBeenCalledTimes(3);expect(f.secret).toHaveBeenCalledTimes(3);
   await expect(f.call({kind:"finalizeDirectorDraft",...f.identity(),draftId:complete.progress!.draftId})).rejects.toThrow("修订");
  }finally{f.close();}
 });
 it("packaged no-authority Worker only locally plans a genuinely large confirmed outline",async()=>{
  const root=mkdtempSync(join(tmpdir(),"v4-large-offline-")),directory=join(root,"project"),parts=Array.from({length:35},(_,i)=>"甲行走"+i+"。");
  const repo=createProject(directory,{title:"fixture",scriptText:parts.join("\r\n"),timeline,episodes:[{id:"e",title:"第一集"}]});
  try{
   const raw=repo.snapshot().project.scriptText,scriptRevision=repo.snapshot().film.scriptRevision;
   edit(repo,{type:"setFilmOutline",outline:{id:"large",scriptRevision,entities:[{id:"a",kind:"character",name:"甲"}],scenes:[{id:"s",episodeId:"e",title:"场"}],
    beats:parts.map((part,i)=>({id:"b"+i,sceneId:"s",text:part,sourceStart:raw.indexOf(part),sourceEnd:raw.indexOf(part)+part.length,kind:"action",characterIds:["a"]}))}});
   const snapshot=repo.snapshot(),at={projectId:snapshot.project.id,revision:snapshot.revision},worker=new WorkerExtras();
   const p=await worker.execute({kind:"previewDirectorRequest",...at},{repo,directory,snapshot,tools});
   if(p.kind!=="directorRequestPreview")throw Error("fixture preview");
   expect(p.progress?.total).toBeGreaterThan(1);expect(p.progress?.blocked).toContain("禁止派发");expect(p.prepared).toBeUndefined();
   await expect(worker.execute({kind:"dispatchDirectorCandidate",...at,requestId:p.request.requestId,preparationId:"forged"},{repo,directory,snapshot,tools})).rejects.toThrow("赠金-only");
   expect(repo.snapshot()).toEqual(snapshot);expect(repo.directorDrafts().read(snapshot.revision)).toBeUndefined();
  }finally{repo.close();rmSync(root,{recursive:true,force:true});}
 });
});



// The independent reviewer reproduced this exact valid title replacement
// plus local checksum rewrite on the previous candidate. The global receipt
// was untouched; now its independently committed digest must stop recovery.
for(const provider of ["google","openai"] as const)it(provider+": rejects a valid but locally replaced payload with a recomputed project digest",async()=>{
 const f=await fixture(provider);
 try{
  const before=f.repo.snapshot();
  await f.authorized();
  const old=f.repo.directorDrafts().read(before.revision)!.units[0]!;
  const altered=structuredClone(old.payload!),value=altered.value as DirectorResponse;
  const originalTitle=value.shots[0]!.title;
  value.shots[0]!.title="本地替换标题，不是模型回片";
  altered.sha256=storyDigest(value);
  const actual=f.ledger.find(old.intent.requestId)!;
  expect(actual.response_id).toBe(altered.responseId);
  expect(actual.validated_payload_sha256).toBe(old.payload!.sha256);
  expect(actual.validated_payload_sha256).not.toBe(altered.sha256);
  const db=new DatabaseSync(join(f.directory,"project.v4.sqlite"));
  db.prepare("UPDATE director_draft_units SET payload=? WHERE ordinal=0").run(JSON.stringify(altered));db.close();
  f.reopen();
  const preview=await f.preview();
  expect(preview.progress).toMatchObject({completed:0,total:3});
  expect(preview.progress?.blocked).toContain("独立账本验证摘要");
  expect(preview.prepared).toBeUndefined();expect(f.ledger.find(old.intent.requestId)).toEqual(actual);
  expect(f.repo.snapshot()).toEqual(before);expect(f.secret).toHaveBeenCalledTimes(1);expect(f.transport).toHaveBeenCalledTimes(1);
  console.log(JSON.stringify({provider,originalTitle,replacedTitle:value.shots[0]!.title,originalDigest:actual.validated_payload_sha256,
   localRecalculatedDigest:altered.sha256,completed:preview.progress?.completed,transportCalls:f.transport.mock.calls.length,publicProposalWrites:0}));
 }finally{f.close();}
});
it("opens a pre-digest SQLite ledger without retroactively trusting its existing candidate",async()=>{
 const f=await fixture();
 try{
  const before=f.repo.snapshot(),a=await f.preview();
  await f.authorized(a.prepared);
  const receipt=f.ledger.find(a.prepared!.requestId)!,marker=f.ledger.identity();
  // Restore the exact earlier table shape/receipt, as on an existing install.
  const db=new DatabaseSync(join(f.root,"global.sqlite"));
  db.exec("ALTER TABLE provider_dispatch DROP COLUMN validated_payload_sha256");db.close();
  f.reopen();
  expect(f.ledger.identity()).toBe(marker);
  expect(f.ledger.find(a.prepared!.requestId)).toEqual({...receipt,validated_payload_sha256:null});
  const preview=await f.preview();
  expect(preview.progress?.blocked).toContain("原回执没有内容摘要");
  expect(preview.progress?.completed).toBe(0);expect(preview.prepared).toBeUndefined();
  expect(f.repo.snapshot()).toEqual(before);expect(f.transport).toHaveBeenCalledTimes(1);expect(f.secret).toHaveBeenCalledTimes(1);
 }finally{f.close();}
});
it("actual SQL failure writing independent digest leaves submitting and no saved payload or retry",async()=>{
 const f=await fixture();
 try{
  const before=f.repo.snapshot(),a=await f.preview();
  const db=new DatabaseSync(join(f.root,"global.sqlite"));
  db.exec(`CREATE TRIGGER reject_fixture_digest BEFORE UPDATE OF validated_payload_sha256 ON provider_dispatch
    WHEN NEW.validated_payload_sha256 IS NOT NULL BEGIN SELECT RAISE(ABORT,'fixture digest write failure'); END;`);db.close();
  await expect(f.authorized(a.prepared)).rejects.toThrow("fixture digest write failure");
  expect(f.ledger.find(a.prepared!.requestId)).toMatchObject({state:"submitting",response_id:null,validated_payload_sha256:null});
  expect(f.repo.directorDrafts().read(before.revision)?.units[0]?.payload).toBeUndefined();
  f.reopen();
  expect((await f.preview()).progress?.blocked).toContain("提交");
  expect(f.repo.snapshot()).toEqual(before);expect(f.secret).toHaveBeenCalledTimes(1);expect(f.transport).toHaveBeenCalledTimes(1);
 }finally{f.close();}
});
