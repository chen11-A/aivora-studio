import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe,it,expect,vi } from "vitest";
import { createProject,openProject,type ProjectRepository,type ProjectCommand } from "../core";
import { DispatchLedger,type ModelCapability,type CreditEvidence } from "../providers";
import type { TimelineDocument } from "../timeline";
import { prepareDirectorJob,dispatchDirectorJob,type DirectorDispatchDependencies } from "./director-job";

const timeline:TimelineDocument={version:1,frameRate:{num:30,den:1},width:640,height:360,tracks:[]};
function edit(repo:ProjectRepository<TimelineDocument>,command:ProjectCommand<TimelineDocument>){
  return repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
}
const model=(provider:"google"|"openai"):ModelCapability=>({scope:{provider,accountId:"fixture",credentialRevision:"1",billingScope:"fixture",remoteProjectId:"fixture",model:"test-model",modelVersion:"test-model",apiVersion:provider==="google"?"v1beta":"v1"},task:"director",sourceUrl:"https://example.test/docs",checkedAt:0,expiresAt:5000,status:"verified"});
function response(provider:"google"|"openai",text:string):Response{
  return provider==="google"?Response.json({responseId:"response",modelVersion:"test-model",candidates:[{finishReason:"STOP",content:{parts:[{text}]}}]}):
    Response.json({id:"response",model:"test-model",status:"completed",output:[{type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text}]}]});
}
const valid={shots:[{title:"对白与动作",beatIds:["one","two"],durationFrames:150}]};
describe("backend director bridge with actual SQLite and official adapter no remote calls",()=>{
 for(const provider of ["google","openai"] as const){
 it(`${provider}: denies unknown credits, persists candidate only, exact dialogue, duplicate attempts never dispatch`,async()=>{
  const root=mkdtempSync(join(tmpdir(),"aivora-director-job-"));
  const dir=join(root,"project"); const source="演员转身。走吧。";
  let repo=createProject(dir,{title:"测试",scriptText:source,timeline,episodes:[{id:"e",title:"第一集"}]});
  const ledger=new DispatchLedger(join(root,"global.sqlite"));
  try{
   edit(repo,{type:"setFilmOutline",outline:{id:"o",scriptRevision:repo.snapshot().film.scriptRevision,
    scenes:[{id:"s",episodeId:"e",title:"室内",locationId:"room"}],entities:[{id:"a",kind:"character",name:"演员"},{id:"room",kind:"location",name:"室内"}],
    beats:[{id:"one",kind:"action",text:"演员转身。",sceneId:"s",sourceStart:0,sourceEnd:5,characterIds:["a"]},
      {id:"two",kind:"dialogue",text:"走吧。",sceneId:"s",sourceStart:5,sourceEnd:source.length,speakerId:"a"}]}});
   const cap=model(provider), request=prepareDirectorJob(repo,cap,{maxOutputTokens:2000},1000);
   const proof:CreditEvidence={requestId:request.id,billingScope:"fixture",proofId:"test-only",availableMicrosUsd:100,boundMicrosUsd:10,expiresAt:2000,funding:"provider-enforced-credits-only"};
   let output=valid;
   const transport=vi.fn(async(_url:string,_init:RequestInit)=>response(provider,JSON.stringify(output)));
   const deps:DirectorDispatchDependencies={ledger,currentCapability:()=>cap,approval:{requestId:request.id,maxMicrosUsd:10,expiresAt:2000},resolveCredential:()=>"synthetic",transport,timeoutMs:1000,now:()=>1000};
   await expect(dispatchDirectorJob(repo,request,deps)).rejects.toThrow("赠金");
   expect(transport).not.toHaveBeenCalled();expect(repo.snapshot().film.proposals).toEqual([]);
   await expect(dispatchDirectorJob(repo,{...request},{...deps,verifyCreditOnly:()=>proof})).rejects.toThrow("后端准备");
   const result=await dispatchDirectorJob(repo,request,{...deps,verifyCreditOnly:()=>proof});
   expect(result.kind).toBe("candidate");expect(transport).toHaveBeenCalledTimes(1);
   expect(transport.mock.calls[0]![1].body).toBe(request.body);
   expect(transport.mock.calls[0]![0]).toContain(provider==="google"?"generativelanguage.googleapis.com":"api.openai.com");
   expect(repo.snapshot().film.adoptedProposalId).toBeUndefined();expect(repo.snapshot().film.proposals[0]?.shots[0]?.lines).toEqual([{beatId:"two",speakerId:"a",text:"走吧。"}]);
   expect(repo.snapshot().film.proposals[0]?.shots[0]?.referenceEntityIds).toEqual(["room","a"]);
   repo.close();repo=openProject(dir);
   expect(repo.snapshot().film.proposals).toHaveLength(1);
   expect(repo.snapshot().timeline).toEqual(timeline);
   await expect(dispatchDirectorJob(repo,request,{...deps,verifyCreditOnly:()=>proof})).rejects.toThrow();
   expect(transport).toHaveBeenCalledTimes(1);
   // A changed model output cannot omit beats or fabricate transcript.
   const invalid=prepareDirectorJob(repo,cap,{maxOutputTokens:2000},1000);
   output={shots:[{title:"缺失",beatIds:["two"],durationFrames:150}]};
   await expect(dispatchDirectorJob(repo,invalid,{...deps,approval:{...deps.approval!,requestId:invalid.id},verifyCreditOnly:()=>({...proof,requestId:invalid.id})})).rejects.toThrow();
   expect(repo.snapshot().film.proposals).toHaveLength(1);
   const stale=prepareDirectorJob(repo,cap,{maxOutputTokens:2000},1000);
   edit(repo,{type:"editScript",scriptText:"另外的原文"});
   await expect(dispatchDirectorJob(repo,stale,{...deps,approval:{...deps.approval!,requestId:stale.id},verifyCreditOnly:()=>({...proof,requestId:stale.id})})).rejects.toThrow("当前后端");
   expect(transport).toHaveBeenCalledTimes(2);
  }finally {repo.close();ledger.close();rmSync(root,{recursive:true,force:true});}
 });
 }
});
