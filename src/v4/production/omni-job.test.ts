import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { createProject, openProject, type ProjectRepository, type ProjectCommand } from "../core";
import { proposeDirector } from "../director";
import { DispatchLedger, OMNI_MODEL_ID, readOmniReference, type ModelCapability, type CreditEvidence } from "../providers";
import { dispatchShotOmni, prepareShotOmni, recoverShotOmni, type ShotOmniDependencies } from "./omni-job";
import type { TimelineDocument } from "../timeline";
import { importMedia, type MediaTools } from "../media";

const tools:MediaTools={ffmpegPath:process.env.AIVORA_V4_FFMPEG??"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE??"ffprobe"};
const timeline:TimelineDocument={version:1,frameRate:{num:30,den:1},width:640,height:360,tracks:[]};
function edit(repo:ProjectRepository<TimelineDocument>,command:ProjectCommand<TimelineDocument>){return repo.execute({command,operationId:randomUUID(),expectedRevision:repo.snapshot().revision});}
function seed(path:string){
 const source="演员转身。";const repo=createProject(path,{title:"测试",scriptText:source,timeline,episodes:[{id:"episode",title:"第一集"}]});
 const outline={id:"outline",scriptRevision:repo.snapshot().film.scriptRevision,scenes:[{id:"scene",episodeId:"episode",title:"室内"}],
 entities:[{id:"actor",kind:"character" as const,name:"演员"}],beats:[{id:"b",sceneId:"scene",kind:"action" as const,text:source,sourceStart:0,sourceEnd:source.length,characterIds:["actor"]}]};
 edit(repo,{type:"setFilmOutline",outline});const proposal=proposeDirector(outline,{id:"proposal",frameRate:timeline.frameRate});
 edit(repo,{type:"addDirectorProposal",proposal});edit(repo,{type:"adoptDirectorProposal",proposalId:proposal.id});return {repo,shotId:proposal.shots[0]!.id};
}

describe("actual local production bridge + provider contract (no remote endpoint contacted)",()=>{
 it("uses actual PNG and JPEG bytes from imported CAS .media paths, never suffix guesses or unapproved dispatch",async()=>{
  const root=mkdtempSync(join(tmpdir(),"v4-omni-refs-")), ledger=new DispatchLedger(join(root,"global.sqlite"));
  let repo:ProjectRepository<TimelineDocument>|undefined;
  try{
   const seeded=seed(join(root,"project"));repo=seeded.repo;
   const records=[];
   for(const [ext,codec,color] of [["png","png","red"],["jpg","mjpeg","blue"]] as const){
    const source=join(root,"reference."+ext);
    execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","color=c="+color+":s=64x64","-frames:v","1","-c:v",codec,"-threads","1",source]);
    const {id,kind,name,relativePath,sha256,byteLength,durationTick}=await importMedia(source,repo.projectDir,tools);
    expect(relativePath).toMatch(/\.media$/);
    edit(repo,{type:"addAsset",asset:{id,kind,name,relativePath,sha256,byteLength,durationTick}});
    const film=repo.snapshot().film;
    edit(repo,{type:"addAssetCandidate",candidate:{id:ext,entityId:"actor",role:ext,assetId:id,scriptRevision:film.scriptRevision,outlineId:film.outline!.id}});
    edit(repo,{type:"adoptAssetCandidate",candidateId:ext});
    records.push({id,source,bytes:readFileSync(source)});
   }
   const now=1000,cap:ModelCapability={scope:{provider:"google",accountId:"test",credentialRevision:"1",billingScope:"fixture",remoteProjectId:"fixture",model:OMNI_MODEL_ID,modelVersion:OMNI_MODEL_ID,apiVersion:"v1beta"},task:"video",sourceUrl:"https://aistudio.google.com/docs/omni",checkedAt:now-1,expiresAt:now+10000,status:"verified",omni:{modes:["references"],resolutions:["360p"]}};
   const input={mode:"references" as const,prompt:"根据已经采用的参考图测试镜头",durationSeconds:3,resolution:"360p" as const,aspectRatio:"16:9" as const};
   const prepared=await prepareShotOmni(repo,seeded.shotId,["jpg","png"],cap,input,tools,undefined,now);
   const expected=[
    {type:"image",mime_type:"image/jpeg",data:records[1]!.bytes.toString("base64")},
    {type:"image",mime_type:"image/png",data:records[0]!.bytes.toString("base64")},
   ];
   expect(JSON.parse(prepared.request.body).input.slice(0,2)).toEqual(expected);
   const path=repo.resolveAssetPath(records[0]!.id);
   await expect(readOmniReference(path,"image/jpeg",records[0]!.id,tools)).rejects.toThrow("真实 PNG/JPEG");
   const changed=Buffer.from(records[0]!.bytes);changed[changed.length-1]=changed.at(-1)!^1;writeFileSync(path,changed);
   await expect(prepareShotOmni(repo,seeded.shotId,["png"],cap,input,tools,undefined,now)).rejects.toThrow();
   writeFileSync(path,records[0]!.bytes);
   const transport=vi.fn(async (_url:string,init:RequestInit)=>{
    expect(init.method).toBe("POST");expect(JSON.parse(String(init.body)).input.slice(0,2)).toEqual(expected);
    return Response.json({id:"reference-test",model:OMNI_MODEL_ID,status:"in_progress"});
   });
   const proof:CreditEvidence={requestId:prepared.request.id,billingScope:"fixture",proofId:"synthetic",availableMicrosUsd:100,boundMicrosUsd:30,expiresAt:now+10000,funding:"provider-enforced-credits-only"};
   const deps:ShotOmniDependencies={ledger,currentCapability:()=>cap,approval:{requestId:prepared.request.id,maxMicrosUsd:30,expiresAt:now+10000},resolveCredential:()=>"synthetic-test-key",transport,timeoutMs:10000,now:()=>now};
   await expect(dispatchShotOmni(repo,prepared,tools,deps)).rejects.toThrow();expect(transport).not.toHaveBeenCalled();
   expect(repo.snapshot().production.jobs).toEqual([]);
   expect((await dispatchShotOmni(repo,prepared,tools,{...deps,verifyCreditOnly:()=>proof})).kind).toBe("pending");
   expect(transport).toHaveBeenCalledTimes(1);expect(repo.snapshot().production.jobs).toHaveLength(1);
  }finally{repo?.close();ledger.close();rmSync(root,{recursive:true,force:true});}
 },30000);
 it("denies missing grant before queueing, saves real decoded candidate on authenticated mock GET, never adopts, and prevents duplicate cost",async()=>{
  const root=mkdtempSync(join(tmpdir(),"v4-provider-inbox-"));const project=join(root,"project");
  let repo:ProjectRepository<TimelineDocument>|undefined;const ledger=new DispatchLedger(join(root,"global.sqlite"));
  try{
   const seeded=seed(project);repo=seeded.repo;const now=1000;const cap:ModelCapability={scope:{provider:"google",accountId:"test",credentialRevision:"1",billingScope:"fixture",remoteProjectId:"fixture",model:OMNI_MODEL_ID,modelVersion:OMNI_MODEL_ID,apiVersion:"v1beta"},task:"video",sourceUrl:"https://aistudio.google.com/docs/omni",checkedAt:now-1,expiresAt:now+10000,status:"verified",omni:{modes:["text"],resolutions:["360p"]}};
   const prepared=await prepareShotOmni(repo,seeded.shotId,[],cap,{mode:"text",prompt:"原创合成动作测试",durationSeconds:3,resolution:"360p",aspectRatio:"16:9"},tools,undefined,now);
   const output=join(root,"fixture.mp4");execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","testsrc2=s=640x360:r=30:d=3","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",output]);
   const bytes=readFileSync(output);
   const wrong=join(root,"wrong.mp4");execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","testsrc2=s=320x180:r=30:d=3","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",wrong]);
   let downloadAttempt=0;
   const transport=vi.fn(async (url:string,init:RequestInit)=>{
     if(init.method==="POST")return Response.json({id:"job123",model:OMNI_MODEL_ID,status:"completed",steps:[{type:"model_output",content:[{type:"video",mime_type:"video/mp4",uri:"files/clip123"}]}]});
     if(url.endsWith("/files/clip123"))return Response.json({name:"files/clip123",state:"ACTIVE"});
     if(url.endsWith("/files/clip123:download?alt=media"))return new Response(new Uint8Array(++downloadAttempt===1?readFileSync(wrong):bytes));
     throw Error("unexpected test URL");
   });
   const proof:CreditEvidence={requestId:prepared.request.id,billingScope:"fixture",proofId:"test-only",availableMicrosUsd:100,boundMicrosUsd:30,expiresAt:now+10000,funding:"provider-enforced-credits-only"};
   const deps:ShotOmniDependencies={ledger,currentCapability:()=>cap,approval:{requestId:prepared.request.id,maxMicrosUsd:30,expiresAt:now+10000},resolveCredential:()=>"synthetic-test-key",transport,timeoutMs:10000,now:()=>now};
   await expect(dispatchShotOmni(repo,prepared,tools,deps)).rejects.toThrow();expect(transport).not.toHaveBeenCalled();expect(repo.snapshot().production.jobs).toEqual([]);
   const approved={...deps,verifyCreditOnly:()=>proof};
   expect((await dispatchShotOmni(repo,prepared,tools,approved)).kind).toBe("pending");
   expect(repo.snapshot().production.jobs[0]?.status).toBe("running");
   await expect(dispatchShotOmni(repo,prepared,tools,approved)).rejects.toThrow();
   // A real but wrong-sized output is not persisted or prematurely terminal.
   expect((await recoverShotOmni(repo,prepared.job.id,tools,approved)).kind).toBe("unknown");
   expect(repo.snapshot().production.takes).toEqual([]);expect(repo.snapshot().assets).toEqual([]);
   expect(ledger.find(prepared.request.id)?.state).toBe("submitting");
   edit(repo,{type:"editScript",scriptText:"演员转身，然后离开。"});
   repo.close();repo=openProject(project);
   const returned=await recoverShotOmni(repo,prepared.job.id,tools,approved);
   expect(returned.kind).toBe("stale");expect(transport.mock.calls.filter(([,v])=>v.method==="POST")).toHaveLength(1);
   const state=repo.snapshot();expect(state.production.jobs[0]?.status).toBe("succeeded");expect(state.production.takes).toHaveLength(1);
   expect(state.production.takeSelections).toEqual([]);expect(state.timeline).toEqual(timeline);
   expect(readFileSync(repo.resolveAssetPath(state.production.takes[0]!.assetId))).toEqual(bytes);
   expect(await repo.verifyAssets()).toEqual([]);
   const before=transport.mock.calls.length;expect((await recoverShotOmni(repo,prepared.job.id,tools,approved)).kind).toBe("closed");
   expect(transport).toHaveBeenCalledTimes(before);expect(ledger.find(prepared.request.id)?.state).toBe("stale");
   const restored=repo.undo(repo.snapshot().revision,"undo-script-not-return");
   expect(restored.project.scriptText).toBe("演员转身。");
   expect(()=>edit(repo!,{type:"adoptShotTake",takeId:restored.production.takes[0]!.id})).toThrow("已过期");
   expect(restored.production.takes[0]?.staleReason).toBeTruthy();
   repo.close();repo=openProject(project);
   expect(repo.snapshot().production.takes[0]?.staleReason).toBeTruthy();
   expect(repo.snapshot().production.takeSelections).toEqual([]);
   expect(transport).toHaveBeenCalledTimes(before);

  }finally{repo?.close();ledger.close();rmSync(root,{recursive:true,force:true});}
 },30000);
});
