import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {expect,it,vi} from "vitest";
import {createProject} from "../core";
import {WorkerExtras} from "../app/worker-extras";
import type {ExtraWorkerRequest} from "../app/extra-contracts";
import {DispatchLedger,type ModelCapability} from "../providers";
import type {TimelineDocument} from "../timeline";
import type {OutlineResponse} from "./schema";

const a="甲在楼梯口拿起钥匙。",b="\r\n甲持钥匙下楼。\r\n甲来到街道。",c="\r\n甲进入院门。\r\n最后放下钥匙";
const script=a+b+c,boundaries=[a.length,a.length+b.length,script.length];
type Data={requestId:string;scriptRevision:string;sourceHash:string;chunkId:string;sourceStart:number;sourceText:string;
  knownEntities:{id:string;name:string;kind:string}[];continuationScene?:{id:string;locationId:string};provisionalCatalog?:boolean};
const scenes=[{id:"stairs",episodeId:"ep",title:"楼梯口",locationId:"loc-stairs"},{id:"street",episodeId:"ep",title:"街道",locationId:"loc-street"},{id:"court",episodeId:"ep",title:"院门",locationId:"loc-court"}];
const entities=[{id:"a",kind:"character" as const,name:"甲"},{id:"key",kind:"prop" as const,name:"钥匙"},
 {id:"loc-stairs",kind:"location" as const,name:"楼梯口"},{id:"loc-street",kind:"location" as const,name:"街道"},{id:"loc-court",kind:"location" as const,name:"院门"}];
const beats=[{sceneId:"stairs",text:a},{sceneId:"stairs",text:"甲持钥匙下楼。"},{sceneId:"street",text:"甲来到街道。"},
 {sceneId:"court",text:"甲进入院门。"},{sceneId:"court",text:"最后放下钥匙"}];
function captured(p:Data):OutlineResponse{
 const quote=(value:string)=>{const start=p.sourceStart+p.sourceText.indexOf(value);return {start,end:start+value.length,quote:value};};
 const inChunk=beats.filter(beat=>p.sourceText.includes(beat.text));
 return {requestId:p.requestId,scriptRevision:p.scriptRevision,sourceHash:p.sourceHash,chunkId:p.chunkId,
  entities:entities.filter(e=>p.sourceText.includes(e.name)&&!p.knownEntities.some(known=>known.id===e.id)).map(e=>({...e,evidence:quote(e.name)})),
  scenes:scenes.filter(scene=>inChunk.some(beat=>beat.sceneId===scene.id)),
  beats:inChunk.map(beat=>({id:"beat-"+quote(beat.text).start,sceneId:beat.sceneId,kind:"action",text:beat.text,evidence:quote(beat.text),
   speakerId:null,speakerEvidence:null,characterIds:["a"],props:beat.text.includes("钥匙")?["key"]:[]})),proposedExpansions:[]};
}
for(const fault of ["none","middle-incomplete","middle-late"] as const)it("actual source outline boundary preserves same scene then real scene change: "+fault,async()=>{
 const dir=mkdtempSync(join(tmpdir(),"v4-scene-continuation-")),directory=join(dir,"project");
 const timeline:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},tracks:[]};
 const repo=createProject(directory,{title:"fixture",scriptText:script,timeline,episodes:[{id:"ep",title:"第一集"}]});
 const ledger=new DispatchLedger(join(dir,"global.sqlite")),before=repo.snapshot();
 const cap:ModelCapability={scope:{provider:"google",accountId:"fixture",credentialRevision:"1",billingScope:"fixture",remoteProjectId:"fixture",model:"fixture",
  modelVersion:"fixture",apiVersion:"v1beta"},task:"director",sourceUrl:"https://example.test/fixture",checkedAt:0,expiresAt:3000,status:"verified"};
 const leases=new Set<string>(),secret=vi.fn(()=> "fixture-secret"),prompts:Data[]=[];
 const transport=vi.fn(async(_url:string,init:RequestInit)=>{
  const prompt=JSON.parse(String(init.body)).contents[0].parts[0].text,p=JSON.parse(prompt.split("\n").at(-1)) as Data;
  prompts.push(p);const response=captured(p);
  if(p.sourceStart===a.length){
   if(fault==="middle-incomplete")response.beats.pop();
   if(fault==="middle-late")repo.execute({expectedRevision:repo.snapshot().revision,operationId:"late-edit",command:{type:"editScript",scriptText:script+"新修订"}});
  }
  return Response.json({responseId:"response-"+p.chunkId,modelVersion:"fixture",candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify(response)}]}}]});
 });
 const extras=new WorkerExtras({currentCapability:()=>cap,now:()=>1000,dependencies:(request,lease)=>({
  ledger,currentCapability:()=>cap,approval:leases.has(lease)?{requestId:request.id,maxMicrosUsd:5,expiresAt:2000}:null,
  verifyCreditOnly:()=>({requestId:request.id,billingScope:"fixture",proofId:"fixture-"+request.id,funding:"provider-enforced-credits-only",availableMicrosUsd:100,boundMicrosUsd:5,expiresAt:2000}),
  resolveCredential:secret,transport,timeoutMs:1000,now:()=>1000,
 })});
 const at=()=>({projectId:repo.snapshot().project.id,revision:repo.snapshot().revision});
 const call=(request:ExtraWorkerRequest)=>extras.execute(request,{repo,directory,snapshot:repo.snapshot(),tools:{ffmpegPath:"ffmpeg",ffprobePath:"ffprobe"}});
 async function approve(){
  const m=await call({kind:"storySegments",...at(),boundaries});
  if(m.kind!=="storySegments")throw Error("segments");
  const approved=await call({kind:"approveStorySegments",...at(),boundaries,sourceHash:m.manifest.sourceHash,chunkIds:m.manifest.chunks.map(chunk=>chunk.id)});
  if(approved.kind!=="storyApproved")throw Error("approved");
  return approved;
 }
 try{
  const approved=await approve(),approvalId=approved.approved.scope.approvalId;
  let progress=approved.progress;
  const first=await call({kind:"previewOutlineRequest",...at(),approvalId,chunkId:progress.nextChunkId!});
  if(first.kind!=="outlineRequestPreview"||!first.prepared)throw Error("prepared");
  for(const [index,range] of [a,b,c].entries()){
   const p=await call({kind:"previewOutlineRequest",...at(),approvalId,chunkId:progress.nextChunkId!});
   if(p.kind!=="outlineRequestPreview"||!p.prepared)throw Error("prepared");
   expect(p.request.data.sourceText).toBe(range);
   if(index>0)expect(p.request.data.continuationScene?.id).toBe(index===1?"stairs":"street");
   const {preparationId,requestId}=p.prepared;
   leases.add(preparationId);
   const operation=call({kind:"dispatchOutlineChunk",...at(),approvalId,requestId,preparationId});
   if(index===1&&fault!=="none"){
    await expect(operation).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(2);expect(prompts[1]?.continuationScene?.id).toBe("stairs");
    expect(repo.snapshot().film.outline).toBeUndefined();expect(repo.snapshot().film.proposals).toEqual([]);
    if(fault==="middle-incomplete"){
     expect(repo.snapshot()).toEqual(before);
     const diagnostic=await call({kind:"previewOutlineRequest",...at(),approvalId,chunkId:progress.nextChunkId!});
     expect(diagnostic.kind==="outlineRequestPreview"&&diagnostic.prepared).toBeUndefined();
     extras.reset();const again=await approve();
     const replay=await call({kind:"previewOutlineRequest",...at(),approvalId,chunkId:again.progress.nextChunkId!});
     if(replay.kind!=="outlineRequestPreview"||!replay.prepared)throw Error("replay");
     expect(replay.prepared.requestId).toBe(first.prepared.requestId);
     expect(replay.prepared.preparationId).not.toBe(first.prepared.preparationId);
     leases.add(replay.prepared.preparationId);
     await expect(call({kind:"dispatchOutlineChunk",...at(),approvalId,requestId:replay.prepared.requestId,preparationId:replay.prepared.preparationId})).rejects.toThrow("账本");
     expect(transport).toHaveBeenCalledTimes(2);expect(secret).toHaveBeenCalledTimes(2);
    }else expect(repo.snapshot().project.scriptText).toBe(script+"新修订");
    return;
   }
   const result=await operation;if(result.kind!=="outlineProgress")throw Error("progress");
   progress=result.progress;expect(repo.snapshot()).toEqual(before);
   if(index<2)expect(progress.candidate).toBeUndefined();
  }
  expect(prompts.map(p=>p.sourceText)).toEqual([a,b,c]);
  const candidate=progress.candidate!;
  expect(candidate.value.outline.scenes.map(scene=>scene.id)).toEqual(["stairs","street","court"]);
  expect(candidate.value.outline.beats.map(beat=>beat.sceneId)).toEqual(["stairs","stairs","street","court","court"]);
  expect(candidate.value.outline.beats.at(-1)?.sourceEnd).toBe(script.length);
  expect(repo.snapshot()).toEqual(before);expect(transport).toHaveBeenCalledTimes(3);
  const confirmed=await call({kind:"confirmOutlineCandidate",...at(),approvalId,candidateId:candidate.id,confirmations:[]});
  if(confirmed.kind!=="project")throw Error("confirmed");
  expect(confirmed.snapshot.revision).toBe(before.revision+1);
  expect(confirmed.snapshot.film.outline?.beats.map(beat=>beat.sceneId)).toEqual(["stairs","stairs","street","court","court"]);
  expect(confirmed.snapshot.project.scriptText).toBe(script);expect(confirmed.snapshot.timeline).toEqual(before.timeline);
 }finally{extras.reset();repo.close();ledger.close();rmSync(dir,{recursive:true,force:true});}
});
