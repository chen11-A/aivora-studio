import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { createProject, openProject, type ProjectRepository, type ProjectCommand } from "../core";
import { proposeDirector } from "../director";
import { DispatchLedger, OMNI_MODEL_ID, type ModelCapability, type CreditEvidence } from "../providers";
import { dispatchShotOmni, prepareShotOmni, recoverShotOmni, type ShotOmniDependencies } from "./omni-job";
import type { TimelineDocument } from "../timeline";
import type { MediaTools } from "../media";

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
