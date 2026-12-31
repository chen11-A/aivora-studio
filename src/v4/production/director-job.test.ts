import {execFileSync} from "node:child_process";
import {mkdtempSync,readFileSync,rmSync,writeFileSync,mkdirSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID} from "node:crypto";
import {describe,it,expect,vi} from "vitest";
import {createProject,openProject,type ProjectRepository,type ProjectCommand} from "../core";
import {DispatchLedger,type ModelCapability,type PreparedRequest} from "../providers";
import {importMedia,type MediaTools} from "../media";
import {plannedReferencesCurrent,type DirectorProposal} from "../film";
import {compileAnimatic} from "../director";
import {buildAnimaticInput} from "../app/worker-animatic";
import {renderAnimatic} from "../animatic";
import {prepareBatchReview} from "./batch-review";
import {parseFilmEdit} from "../mcp/film-edit";
import {WorkerExtras} from "../app/worker-extras";
import type {ExtraWorkerRequest} from "../app/extra-contracts";
import type {OutlineAuthority,OutlinePreparedReview} from "./outline-session";
import {sourceHash,storyDigest,type DirectorRequestData} from "../story";
import type {DirectorResponse} from "../story/schema";
import type {TimelineDocument} from "../timeline";

const tools:MediaTools={ffmpegPath:process.env.AIVORA_V4_FFMPEG??"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE??"ffprobe"};
const timeline:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},audioMode:"native",tracks:[]};
const text="甲在门边拿钥匙。\r\n走吧。\r\n乙在街道回头。\r\n等等。";
type Repo=ProjectRepository<TimelineDocument>;
type Provider="google"|"openai";
type Prompt=Omit<DirectorRequestData,"scope">&{requestId:string;scriptRevision:string;outlineId:string};
const edit=(repo:Repo,command:ProjectCommand<TimelineDocument>)=>repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
const model=(provider:Provider):ModelCapability=>({scope:{provider,accountId:"fixture",credentialRevision:"1",billingScope:"fixture-grant",remoteProjectId:"fixture",
 model:"fixture-model",modelVersion:"fixture-model",apiVersion:provider==="google"?"v1beta":"v1"},task:"director",sourceUrl:"https://example.test/fixture",checkedAt:0,expiresAt:5000,status:"verified"});
function envelope(provider:Provider,value:DirectorResponse){
 return provider==="google"?Response.json({responseId:"fixture",modelVersion:"fixture-model",candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify(value)}]}}]}):
 Response.json({id:"fixture",model:"fixture-model",status:"completed",output:[{type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:JSON.stringify(value)}]}]});
}
function promptData(provider:Provider,body:string):Prompt{
 const json=JSON.parse(body);
 const prompt=provider==="google"?json.contents[0].parts[0].text:json.input[0].content[0].text;
 if(provider==="openai")expect(json.store).toBe(false);
 expect(body).not.toContain("data:image");expect(body).not.toContain("fixture-secret");
 return JSON.parse(prompt.split("\n").at(-1));
}
function captured(p:Prompt):DirectorResponse{
 return {requestId:p.requestId,scriptRevision:p.scriptRevision,outlineId:p.outlineId,planId:p.planId,
  shots:[{id:"old-shot",sceneId:"s1",title:"门边反应",beatIds:["action1","line1"],durationTick:960000,lines:[{beatId:"line1",speakerId:"a",text:"走吧。"}],
    referenceEntityIds:["a","door","key"],referenceCandidateIds:["night-side","door-ref","key-ref"]},
   {id:"old-shot-b",sceneId:"s2",title:"街道反应",beatIds:["action2","line2"],durationTick:960000,lines:[{beatId:"line2",speakerId:"b",text:"等等。"}],
    referenceEntityIds:["b","street"],referenceCandidateIds:[]}],
   proposedExpansions:[{beatId:"action1",kind:"camera",description:"门边建立空间，保留钥匙动作"},{beatId:"line2",kind:"reaction",description:"说完后留反应建议"}]};
}
async function setup(provider:Provider,withProduction=false,groundedAlternate=false){
 const root=mkdtempSync(join(tmpdir(),"v4-rich-director-")),directory=join(root,"project");
 let repo=createProject(directory,{title:"fixture",scriptText:text,timeline,episodes:[{id:"e",title:"第一集"}]});
 const ledger=new DispatchLedger(join(root,"global.sqlite")),cap=model(provider);
 const scriptRevision=repo.snapshot().film.scriptRevision;
 const entities=[{id:"a",kind:"character" as const,name:"甲"},{id:"b",kind:"character" as const,name:"乙"},
  {id:"door",kind:"location" as const,name:"门边"},{id:"street",kind:"location" as const,name:"街道"},{id:"key",kind:"prop" as const,name:"钥匙"}];
 function range(s:string){return {sourceStart:text.indexOf(s),sourceEnd:text.indexOf(s)+s.length};}
 edit(repo,{type:"setFilmOutline",outline:{id:"o",scriptRevision,entities,
  scenes:[{id:"s1",title:"门边",episodeId:"e",locationId:"door"},{id:"s2",title:"街道",episodeId:"e",locationId:"street"}],
  beats:[
   {id:"action1",kind:"action",sceneId:"s1",text:"甲在门边拿钥匙。",...range("甲在门边拿钥匙。"),characterIds:["a"],props:["key"]},
   {id:"line1",kind:"dialogue",sceneId:"s1",text:"走吧。",...range("走吧。"),speakerId:"a"},
   {id:"action2",kind:"action",sceneId:"s2",text:"乙在街道回头。",...range("乙在街道回头。"),characterIds:["b"],...(groundedAlternate?{stateBefore:{door:"明确确认的回忆空间"}}:{})},
   {id:"line2",kind:"dialogue",sceneId:"s2",text:"等等。",...range("等等。"),speakerId:"b"}]}});
 const old:DirectorProposal={id:"old-plan",scriptRevision,outlineId:"o",shots:[
  {id:"old-shot",sceneId:"s1",title:"旧镜头",beatIds:["action1","line1"],durationTick:960000,referenceEntityIds:["a","door","key"],lines:[{beatId:"line1",speakerId:"a",text:"走吧。"}]},
  {id:"old-shot-b",sceneId:"s2",title:"另一个镜头",beatIds:["action2","line2"],durationTick:960000,referenceEntityIds:["b","street",...(groundedAlternate?["door"]:[])],lines:[{beatId:"line2",speakerId:"b",text:"等等。"}]}]};
 edit(repo,{type:"addDirectorProposal",proposal:old});edit(repo,{type:"adoptDirectorProposal",proposalId:old.id});
 edit(repo,{type:"addFilmVariant",variant:{id:"night",entityId:"a",name:"雨夜版",scriptRevision,outlineId:"o"}});
 const assets=new Map<string,{id:string;sha256:string;bytes:Buffer}>();
 async function importAsset(path:string){
  const {id,kind,name,relativePath,sha256,byteLength,durationTick}=await importMedia(path,directory,tools);
  edit(repo,{type:"addAsset",asset:{id,kind,name,relativePath,sha256,byteLength,durationTick}});
  return {id,sha256,bytes:readFileSync(repo.resolveAssetPath(id))};
 }
 const references=[
  {id:"mother",entityId:"a",role:"primary",color:"red",used:true},
  {id:"mother-new",entityId:"a",role:"primary",color:"magenta",used:false},
  {id:"night-side",entityId:"a",role:"side",variantId:"night",color:"blue",used:true},
  {id:"night-side-new",entityId:"a",role:"side",variantId:"night",color:"green",used:false},
  {id:"door-ref",entityId:"door",role:"primary",color:"yellow",used:true},
  {id:"key-ref",entityId:"key",role:"primary",color:"cyan",used:true}
 ];
 for(const ref of references){
  // Same display filename with different actual CAS digests.
  const folder=join(root,ref.id);mkdirSync(folder);
  const path=join(folder,"ref.png");
  execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","color="+ref.color+":s=100x100","-frames:v","1","-threads","1",path]);
  const asset=await importAsset(path);assets.set(ref.id,asset);
  edit(repo,{type:"addAssetCandidate",candidate:{id:ref.id,entityId:ref.entityId,role:ref.role,variantId:ref.variantId,
   assetId:asset.id,scriptRevision,outlineId:"o"}});
  if(ref.used)edit(repo,{type:"adoptAssetCandidate",candidateId:ref.id});
 }
 if(withProduction){
  const video=join(root,"old.mp4"),audio=join(root,"old.wav");
  execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","color=orange:s=320x180:r=30:d=1","-c:v","libx264","-threads","1",video]);
  execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","anullsrc=r=48000:cl=mono","-t","1","-c:a","pcm_s16le",audio]);
  const picture=await importAsset(video),voice=await importAsset(audio);assets.set("old-video",picture);assets.set("old-audio",voice);
  edit(repo,{type:"addShotTake",take:{id:"old-take",shotId:"old-shot",assetId:picture.id,scriptRevision,outlineId:"o",proposalId:old.id,
   sourceInTick:0,sourceOutTick:240000,referenceCandidateIds:["mother"]}});
  edit(repo,{type:"adoptShotTake",takeId:"old-take",timeline:{...timeline,audioMode:"tracks",tracks:[
   {id:"v",kind:"video",clips:[{id:"placed",shotId:"old-shot",takeId:"old-take",assetId:picture.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:0}]},
   {id:"voice",kind:"audio",clips:[{id:"voice-clip",assetId:voice.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:0,audioRole:"dialogue",gain:1}]}
  ]}});
  edit(repo,{type:"setShotLock",shotId:"old-shot",locked:true});
 }
 const state={authorized:new Set<string>(),proof:true,available:100,changed:false};
 const secret=vi.fn(()=> "fixture-secret-not-real");
 let respond=async(p:Prompt)=>captured(p);
 const transport=vi.fn(async(url:string,init:RequestInit)=>{
  expect(url).toBe(provider==="google"?"https://generativelanguage.googleapis.com/v1beta/models/fixture-model:generateContent":"https://api.openai.com/v1/responses");
  expect(String(init.body)).not.toContain(directory);expect(init.redirect).toBe("error");
  return envelope(provider,await respond(promptData(provider,String(init.body))));
 });
 const authority:OutlineAuthority={currentCapability:()=>cap,now:()=>1000,dependencies:(request:PreparedRequest,lease:string)=>({
  ledger,currentCapability:()=>state.changed?{...cap,scope:{...cap.scope,credentialRevision:"2"}}:cap,
  approval:state.authorized.has(lease)?{requestId:request.id,maxMicrosUsd:10,expiresAt:2000}:null,
  verifyCreditOnly:()=>state.proof?{requestId:request.id,billingScope:request.scope.billingScope,funding:"provider-enforced-credits-only",
    proofId:"fixture-"+request.id,availableMicrosUsd:state.available,boundMicrosUsd:10,expiresAt:2000}:null,
  resolveCredential:secret,transport,timeoutMs:4000,now:()=>1000,
 })};
 const extras=new WorkerExtras(authority);
 const at=()=>({projectId:repo.snapshot().project.id,revision:repo.snapshot().revision});
 const call=(request:ExtraWorkerRequest,signal?:AbortSignal,target=extras)=>target.execute(request,{repo,directory,snapshot:repo.snapshot(),tools,signal});
 async function preview(target=extras){
  const result=await call({kind:"previewDirectorRequest",...at()},undefined,target);
  if(result.kind!=="directorRequestPreview")throw Error("fixture preview");
  return result;
 }
 const dispatch=(p:Pick<OutlinePreparedReview,"requestId"|"preparationId">,signal?:AbortSignal,target=extras)=>call({kind:"dispatchDirectorCandidate",...at(),requestId:p.requestId,preparationId:p.preparationId},signal,target);
 const cancel=(p:Pick<OutlinePreparedReview,"requestId"|"preparationId">)=>call({kind:"cancelDirectorCandidate",...at(),requestId:p.requestId,preparationId:p.preparationId});
 return {root,directory,assets,ledger,get repo(){return repo;},extras,state,secret,transport,preview,dispatch,cancel,call,at,transform(fn:typeof respond){respond=fn;},reopen(){extras.reset();repo.close();repo=openProject(directory);},
  close(){extras.reset();repo.close();ledger.close();rmSync(root,{recursive:true,force:true});}};
}

describe("F02 rich director through actual WorkerExtras, provider adapters and SQLite",()=>{
 it("packaged no-authority composition still only previews the rich request and denies a forged dispatch",async()=>{
  const f=await setup("google"),offline=new WorkerExtras();
  try{
   const before=f.repo.snapshot(),p=await f.preview(offline);
   expect(p.prepared).toBeUndefined();expect(p.request.data.selectedReferences).toHaveLength(4);
   expect(p.request.data.minimumBeatFrames).toEqual([{beatId:"action1",frames:60},{beatId:"line1",frames:31},{beatId:"action2",frames:60},{beatId:"line2",frames:31}]);
   await expect(f.dispatch({requestId:p.request.requestId,preparationId:"forged"},undefined,offline)).rejects.toThrow("赠金-only");
   expect(f.repo.snapshot()).toEqual(before);expect(f.secret).not.toHaveBeenCalled();expect(f.transport).not.toHaveBeenCalled();
  }finally{f.close();}
 },30000);
 for(const provider of ["google","openai"] as const)it(provider+": persists exact planned refs and expansions, then explicit adoption / changed ref review / old timeline preservation",async()=>{
  const f=await setup(provider,true);
  try{
   const before=f.repo.snapshot(),p=await f.preview(),prepared=p.prepared!;
   expect(p.request.data.selectedReferences.map(ref=>ref.candidateId)).toEqual(["mother","night-side","door-ref","key-ref"]);
   expect((await f.preview()).prepared).toEqual(prepared);
   await expect(f.dispatch({...prepared,preparationId:"forged"})).rejects.toThrow("当前后端");
   await expect(f.dispatch(prepared)).rejects.toThrow("授权");
   f.state.authorized.add(prepared.preparationId);f.state.proof=false;
   await expect(f.dispatch(prepared)).rejects.toThrow("赠金");f.state.proof=true;f.state.changed=true;
   await expect(f.dispatch(prepared)).rejects.toThrow("账户");f.state.changed=false;
   const abort=new AbortController();abort.abort();await expect(f.dispatch(prepared,abort.signal)).rejects.toThrow("取消");
   expect(f.secret).not.toHaveBeenCalled();expect(f.transport).not.toHaveBeenCalled();expect(f.ledger.find(prepared.requestId)).toBeUndefined();
   const result=await f.dispatch(prepared);
   if(result.kind!=="project")throw Error("fixture candidate");
   const candidate=result.snapshot.film.proposals.at(-1)!;
   expect(candidate.id).toBe(p.request.data.planId);expect(candidate.shots.map(shot=>shot.id)).toEqual([candidate.id+":shot:1",candidate.id+":shot:2"]);
   expect(candidate.shots.map(shot=>shot.lines)).toEqual([[{beatId:"line1",speakerId:"a",text:"走吧。"}],[{beatId:"line2",speakerId:"b",text:"等等。"}]]);
   expect(candidate.review).toEqual({sourceProposalId:candidate.id,preparedRequestId:prepared.requestId,referenceDigest:p.request.data.scope.referenceDigest,
    references:p.request.data.selectedReferences.map(ref=>JSON.parse(JSON.stringify(ref))),
    shotReferences:[{shotId:candidate.shots[0]!.id,referenceCandidateIds:["night-side","door-ref","key-ref"]},{shotId:candidate.shots[1]!.id,referenceCandidateIds:[]}],
    proposedExpansions:captured(promptData(provider,String(f.transport.mock.calls[0]![1].body))).proposedExpansions});
   expect(storyDigest(candidate.review!.references)).toBe(candidate.review!.referenceDigest);
   expect(result.snapshot.film.adoptedProposalId).toBe("old-plan");expect(result.snapshot.shots).toEqual(before.shots);
   expect(result.snapshot.timeline).toEqual(before.timeline);expect(result.snapshot.production).toEqual(before.production);expect(result.snapshot.assets).toEqual(before.assets);
   expect(sourceHash(String(f.transport.mock.calls[0]![1].body))).toBe(prepared.bodySha256);expect(f.transport).toHaveBeenCalledTimes(1);
   expect(f.ledger.find(prepared.requestId)?.state).toBe("candidate");
   await expect(f.dispatch(prepared)).rejects.toThrow("当前后端");
   f.reopen();expect(f.repo.snapshot().film.proposals.at(-1)).toEqual(candidate);expect(f.repo.snapshot().film.adoptedProposalId).toBe("old-plan");
   f.repo.undo(f.repo.snapshot().revision,"undo-candidate");expect(f.repo.snapshot().film.proposals).toEqual(before.film.proposals);
   f.repo.redo(f.repo.snapshot().revision,"redo-candidate");expect(f.repo.snapshot().film.proposals.at(-1)).toEqual(candidate);
   // Old manual IPC/MCP proposal payload cannot claim structured review/receipt.
   expect(parseFilmEdit({type:"addDirectorProposal",proposal:candidate})).toBeUndefined();
   const malformed=structuredClone(candidate);malformed.id="wrong-catalog";malformed.review!.sourceProposalId=malformed.id;malformed.review!.references[0]!.sha256="0".repeat(64);
   const preMalformed=f.repo.snapshot();
   expect(()=>edit(f.repo,{type:"addDirectorProposal",proposal:malformed})).toThrow("审查参考");
   expect(f.repo.snapshot()).toEqual(preMalformed);
   // Recomputing the catalog digest does not permit a forged archived role/variant.
   const wrongRole=structuredClone(candidate);wrongRole.id="wrong-role";wrongRole.review!.sourceProposalId=wrongRole.id;
   wrongRole.review!.references[0]!.role="invented-role";wrongRole.review!.referenceDigest=storyDigest(wrongRole.review!.references);
   expect(()=>edit(f.repo,{type:"addDirectorProposal",proposal:wrongRole})).toThrow("原始候选");
   const wrongDerived={...candidate,id:"wrong-derived",shots:candidate.shots.map((shot,i)=>i?shot:{...shot,title:"不是原来源的改写"})};
   expect(()=>edit(f.repo,{type:"addDirectorProposal",proposal:wrongDerived})).toThrow("审查来源不一致");
   expect(f.repo.snapshot()).toEqual(preMalformed);
   // Same approved reference identity has independent mother and variant.
   edit(f.repo,{type:"adoptAssetCandidate",candidateId:"mother-new"});expect(plannedReferencesCurrent(f.repo.snapshot().film,candidate)).toBe(true);
   edit(f.repo,{type:"adoptAssetCandidate",candidateId:"night-side-new"});const changed=f.repo.snapshot();
   expect(plannedReferencesCurrent(changed.film,candidate)).toBe(false);
   expect(()=>edit(f.repo,{type:"adoptDirectorProposal",proposalId:candidate.id})).toThrow("计划选中的参考版本已变化");
   expect(f.repo.snapshot()).toEqual(changed);f.repo.undo(f.repo.snapshot().revision,"undo-ref-change");
   // Adjusting the real stored proposal's duration does not claim a fresh structured response.
   const derived={...candidate,id:"manual-duration",shots:candidate.shots.map((shot,i)=>i?shot:{...shot,durationTick:1200000})};
   compileAnimatic(f.repo.snapshot().film.outline!,derived,timeline.frameRate);
   edit(f.repo,{type:"addDirectorProposal",proposal:derived});expect(f.repo.snapshot().film.proposals.at(-1)?.review).toEqual(candidate.review);
   edit(f.repo,{type:"adoptDirectorProposal",proposalId:derived.id});
   expect(f.repo.snapshot().film.adoptedProposalId).toBe(derived.id);expect(f.repo.snapshot().timeline).toEqual(before.timeline);
   expect(f.repo.snapshot().production).toEqual(before.production);
   const [shot1,shot2]=derived.shots;
   expect(prepareBatchReview(f.repo.snapshot(),[shot1!.id,shot2!.id]).jobs.map(job=>job.referenceCandidateIds)).toEqual([["night-side","door-ref","key-ref"],[]]);
   // Changing an adopted plan's referenced variant must not modify any previous
   // shot, audio or the intended archived animatic reference. New batch rejects that shot.
   edit(f.repo,{type:"adoptAssetCandidate",candidateId:"night-side-new"});
   const after=f.repo.snapshot();expect(after.film.adoptedProposalId).toBe(derived.id);
   expect(()=>prepareBatchReview(after,[shot1!.id])).toThrow("参考版本已变化");
   expect(prepareBatchReview(after,[shot2!.id]).jobs[0]?.referenceCandidateIds).toEqual([]);
   const animatic=buildAnimaticInput(after),night=f.assets.get("night-side")!;
   expect(animatic.assetIds).toEqual([night.id]);expect(animatic.input.shots[0]?.reference).toEqual({assetId:night.id,sha256:night.sha256});
   expect(animatic.input.shots[1]?.reference).toBeUndefined();expect(animatic.input.shots[1]?.dialogue[0]?.text).toBe("等等。");
   if(provider==="google"){
    const path=join(f.root,"story-review.mp4");
    const rendered=await renderAnimatic(animatic.input,id=>f.repo.resolveAssetPath(id),path,tools);
    expect(rendered.shots.map(shot=>shot.visual)).toEqual(["reference","placeholder"]);
    expect(rendered.probe.video?.frameCount).toBe(270);expect(rendered.audio).toBe("silent-planned-dialogue");
    const raw=execFileSync(tools.ffmpegPath,["-v","error","-i",path,"-map","0:v","-vf","crop=2:2:159:100","-f","rawvideo","-pix_fmt","rgb24","-threads","1","pipe:1"]);
    const first=raw.subarray(0,3),last=raw.subarray(150*12,150*12+3);
    expect(first[2]).toBeGreaterThan(200);expect(first[0]).toBeLessThan(40);expect(first[1]).toBeLessThan(40);
    expect(Math.max(...last)).toBeLessThan(90);expect(Math.min(...last)).toBeGreaterThan(20);
   }
   f.reopen();expect(f.repo.snapshot().film.proposals.at(-1)?.review).toEqual(candidate.review);
   expect(f.repo.snapshot().timeline).toEqual(before.timeline);expect(f.repo.snapshot().production).toEqual(before.production);expect(await f.repo.verifyAssets()).toEqual([]);
   for(const asset of f.assets.values())expect(readFileSync(f.repo.resolveAssetPath(asset.id))).toEqual(asset.bytes);
   edit(f.repo,{type:"editScript",scriptText:text+"新稿"});const revised=f.repo.snapshot();
   expect(()=>edit(f.repo,{type:"adoptDirectorProposal",proposalId:derived.id})).toThrow("提纲");
   expect(f.repo.snapshot()).toEqual(revised);
   f.reopen();expect(f.repo.snapshot().film.proposals.at(-1)?.review).toEqual(candidate.review);
   expect(f.repo.snapshot().timeline).toEqual(before.timeline);
  }finally{f.close();}
 },60000);
 for(const fault of ["speaker","truncated","ref","expansion","duration","late","late-ref","tamper-before","tamper-after","budget","cancel"] as const)it(fault+": no automatic adoption, no stale write or implicit retry",async()=>{
  const f=await setup("google");
  try{
   const before=f.repo.snapshot(),p=await f.preview(),q=p.prepared!;f.state.authorized.add(q.preparationId);
   const asset=f.assets.get("night-side")!,path=f.repo.resolveAssetPath(asset.id);
   const tamper=()=>writeFileSync(path,Buffer.alloc(asset.bytes.length,17));
   let release!:()=>void,entered!:()=>void;
   const paused=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
   f.transform(async p=>{
    const value=captured(p);
    if(fault==="speaker")value.shots[0]!.lines[0]!.speakerId="b";
    if(fault==="truncated")value.shots.pop();
    if(fault==="ref")value.shots[0]!.referenceCandidateIds.push("night-side-new");
    if(fault==="expansion")value.proposedExpansions[0]!.beatId="unknown";
    if(fault==="duration")value.shots[0]!.durationTick=8000;
    if(fault==="late")edit(f.repo,{type:"editScript",scriptText:text+"改稿"});
    if(fault==="late-ref")edit(f.repo,{type:"adoptAssetCandidate",candidateId:"night-side-new"});
    if(fault==="tamper-after")tamper();
    if(fault==="cancel"){entered();await paused;}
    return value;
   });
   if(fault==="tamper-before")tamper();
   if(fault==="budget")f.state.available=0;
   const operation=f.dispatch(q),rejected=expect(operation).rejects.toThrow();
   if(fault==="cancel"){
    await started;await expect(f.dispatch(q)).rejects.toThrow("当前后端");
    expect(await f.cancel(q)).toEqual({kind:"cancelled"});release();
   }
   await rejected;
   const after=f.repo.snapshot();
   if(fault==="tamper-before"||fault==="budget"){
    expect(f.transport).not.toHaveBeenCalled();expect(f.secret).not.toHaveBeenCalled();expect(f.ledger.find(q.requestId)).toBeUndefined();
   }else{expect(f.transport).toHaveBeenCalledTimes(1);expect(f.ledger.find(q.requestId)).toBeDefined();}
   if(fault!=="late"&&fault!=="late-ref")expect(after).toEqual(before);
   expect(after.film.proposals).toEqual(before.film.proposals);expect(after.film.adoptedProposalId).toBe(before.film.adoptedProposalId);
   expect(after.timeline).toEqual(before.timeline);expect(after.production).toEqual(before.production);
   if(fault==="tamper-before"||fault==="tamper-after")writeFileSync(path,asset.bytes);
   if(fault==="speaker"){
    expect((await f.preview()).prepared).toBeUndefined();
    f.reopen();const fresh=(await f.preview()).prepared!;
    expect(fresh.requestId).toBe(q.requestId);expect(fresh.preparationId).not.toBe(q.preparationId);
    f.state.authorized.add(fresh.preparationId);
    await expect(f.dispatch(fresh)).rejects.toThrow("账本");expect(f.transport).toHaveBeenCalledTimes(1);
   }
  }finally{f.close();}
 },30000);
 for(const explicitlyGrounded of [false,true])it(`confirmed different scene ${explicitlyGrounded?"allows explicitly grounded recall":"rejects leaked old location"}`,async()=>{
  const f=await setup("google",false,explicitlyGrounded);
  try{
   const before=f.repo.snapshot();
   f.transform(async data=>{
    const result=captured(data);result.shots[1]!.referenceEntityIds.push("door");result.shots[1]!.referenceCandidateIds.push("door-ref");return result;
   });
   const p=await f.preview(),q=p.prepared!;f.state.authorized.add(q.preparationId);
   if(!explicitlyGrounded){
    await expect(f.dispatch(q)).rejects.toThrow("独立场次");
    expect(f.repo.snapshot()).toEqual(before);expect(f.transport).toHaveBeenCalledTimes(1);
    expect((await f.preview()).prepared).toBeUndefined();
   }else{
    const result=await f.dispatch(q);if(result.kind!=="project")throw Error("expected grounded candidate");
    const candidate=result.snapshot.film.proposals.at(-1)!;
    expect(candidate.shots[1]!.sceneId).toBe("s2");
    expect(result.snapshot.film.outline?.scenes.find(scene=>scene.id==="s2")?.locationId).toBe("street");
    expect(candidate.review?.shotReferences[1]?.referenceCandidateIds).toEqual(["door-ref"]);
    expect(result.snapshot.film.adoptedProposalId).toBe(before.film.adoptedProposalId);
    expect(result.snapshot.timeline).toEqual(before.timeline);
   }
  }finally{f.close();}
 },30000);
 it("queued preview cannot resurrect a cancelled director lease",async()=>{
  const f=await setup("openai");
  try{
   const before=f.repo.snapshot(),old=(await f.preview()).prepared!;
   f.state.authorized.add(old.preparationId);
   let release!:()=>void;const barrier=new Promise<void>(r=>release=r),queuedPreview=barrier.then(()=>f.preview());
   const queuedDispatch=queuedPreview.then(()=>f.dispatch(old)),rejected=expect(queuedDispatch).rejects.toThrow("当前后端");
   expect(await f.cancel(old)).toEqual({kind:"cancelled"});release();
   const fresh=(await queuedPreview).prepared!;await rejected;
   expect(fresh.requestId).toBe(old.requestId);expect(fresh.preparationId).not.toBe(old.preparationId);
   expect(f.secret).not.toHaveBeenCalled();expect(f.transport).not.toHaveBeenCalled();expect(f.ledger.find(old.requestId)).toBeUndefined();
   await expect(f.cancel(old)).rejects.toThrow("匹配");await expect(f.dispatch(fresh)).rejects.toThrow("授权");
   expect(f.repo.snapshot()).toEqual(before);expect(f.transport).not.toHaveBeenCalled();
   f.state.authorized.add(fresh.preparationId);expect((await f.dispatch(fresh)).kind).toBe("project");
   expect(f.transport).toHaveBeenCalledTimes(1);expect(f.repo.snapshot().film.adoptedProposalId).toBe("old-plan");
  }finally{f.close();}
 },30000);
});
