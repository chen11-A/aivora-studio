import { execFileSync } from "node:child_process";
import { mkdtempSync,rmSync,readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe,it,expect,vi } from "vitest";
import { createProject,openProject,type ProjectRepository,type ProjectCommand } from "../core";
import { importMedia,type MediaTools } from "../media";
import { DispatchLedger,type ModelCapability,type CreditEvidence } from "../providers";
import type { TimelineDocument } from "../timeline";
import { prepareImageJob,dispatchImageJob,type ImageJobDependencies } from "./image-job";

const tools:MediaTools={ffmpegPath:process.env.AIVORA_V4_FFMPEG??"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE??"ffprobe"};
const timeline:TimelineDocument={version:1,frameRate:{num:30,den:1},width:640,height:360,tracks:[]};
function edit(repo:ProjectRepository<TimelineDocument>,command:ProjectCommand<TimelineDocument>){
 return repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
}
const cap=(provider:"google"|"openai"):ModelCapability=>({scope:{provider,accountId:"fixture",credentialRevision:"1",billingScope:"fixture",remoteProjectId:"fixture",model:"test-model",modelVersion:"test-model",apiVersion:provider==="google"?"v1beta":"v1"},task:"image",sourceUrl:"https://example.test/docs",checkedAt:0,expiresAt:5000,status:"verified",imageModalities:["IMAGE"]});
function png(path:string,color:string){
 execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","color="+color+":s=1024x1024","-frames:v","1","-c:v","png","-threads","1",path]);return readFileSync(path);
}
function response(provider:"google"|"openai",bytes:Buffer):Response{
 const base64=bytes.toString("base64");
 return provider==="google"?Response.json({responseId:"response",modelVersion:"test-model",candidates:[{finishReason:"STOP",content:{parts:[{inlineData:{mimeType:"image/png",data:base64}}]}}]}):
  Response.json({data:[{b64_json:base64}]},{headers:{"x-request-id":"response"}});
}
describe("actual generated image candidate and local media/SQLite, no remote requests",()=>{
 for(const provider of ["google","openai"] as const){
 it(`${provider}: exact proof, selected identity and actual PNG, no adoption, Undo retains verified image`,async()=>{
  const root=mkdtempSync(join(tmpdir(),"aivora-image-job-"));const dir=join(root,"project");
  const source="演员走进室内。";let repo=createProject(dir,{title:"测试",scriptText:source,timeline,episodes:[{id:"e",title:"第一集"}]});
  const ledger=new DispatchLedger(join(root,"global.sqlite"));
  try{
   const revision=repo.snapshot().film.scriptRevision;
   edit(repo,{type:"setFilmOutline",outline:{id:"o",scriptRevision:revision,scenes:[{id:"s",episodeId:"e",title:"室内",locationId:"room"}],entities:[{id:"a",kind:"character",name:"演员"},{id:"room",kind:"location",name:"室内"}],beats:[{id:"one",kind:"action",text:source,sceneId:"s",sourceStart:0,sourceEnd:source.length,characterIds:["a"]}]}});
   edit(repo,{type:"addFilmVariant",variant:{id:"v",entityId:"a",name:"室内服装",description:"蓝色衣服",scriptRevision:revision,outlineId:"o"}});
   const oldPath=join(root,"old.png");png(oldPath,"red");const old=await importMedia(oldPath,dir,tools);
   const {id,kind,name,relativePath,sha256,byteLength,durationTick}=old;
   edit(repo,{type:"addAsset",asset:{id,kind,name,relativePath,sha256,byteLength,durationTick}});
   const adopted={id:"manual",entityId:"a",role:"primary",variantId:"v",scriptRevision:revision,outlineId:"o",assetId:old.id};
   edit(repo,{type:"addAssetCandidate",candidate:adopted});edit(repo,{type:"adoptAssetCandidate",candidateId:adopted.id});
   const model=cap(provider),input={entityId:"a",role:"primary",variantId:"v",visualDirection:"演员肖像，蓝色衣服",...(provider==="openai"?{openAi:{size:"1024x1024" as const,quality:"low" as const}}:{})};
   expect(()=>prepareImageJob(repo,model,{...input,entityId:"room"},1000)).toThrow("变体");
   const request=prepareImageJob(repo,model,input,1000);
   const bytes=png(join(root,"generated.png"),"blue");
   const proof:CreditEvidence={requestId:request.id,billingScope:"fixture",proofId:"test-only",availableMicrosUsd:100,boundMicrosUsd:10,expiresAt:2000,funding:"provider-enforced-credits-only"};
   let returned=bytes;
   const transport=vi.fn(async(_url:string,_init:RequestInit)=>response(provider,returned));
   const deps:ImageJobDependencies={ledger,currentCapability:()=>model,approval:{requestId:request.id,maxMicrosUsd:10,expiresAt:2000},resolveCredential:()=>"synthetic",transport,timeoutMs:1000,now:()=>1000};
   await expect(dispatchImageJob(repo,request,tools,deps)).rejects.toThrow("赠金");
   expect(transport).not.toHaveBeenCalled();expect(repo.snapshot().film.candidates).toHaveLength(1);
   const result=await dispatchImageJob(repo,request,tools,{...deps,verifyCreditOnly:()=>proof});
   expect(result.kind).toBe("candidate");if(result.kind!=="candidate")throw Error("fixture");
   const imported=result.candidate.asset;expect(result.candidate.width).toBe(1024);expect(result.candidate.height).toBe(1024);
   expect(transport.mock.calls[0]![1].body).toBe(request.body);
   expect(transport.mock.calls[0]![0]).toContain(provider==="google"?"generativelanguage.googleapis.com":"api.openai.com");
   expect(repo.snapshot().film.adoptions[0]?.candidateId).toBe("manual");
   expect(readFileSync(repo.resolveAssetPath(imported.id))).toEqual(bytes);
   expect(repo.snapshot().film.candidates).toHaveLength(2);
   repo.close();repo=openProject(dir);
   repo.undo(repo.snapshot().revision,"undo-return");expect(repo.snapshot().film.candidates).toHaveLength(1);
   expect(repo.snapshot().assets.some(a=>a.id===imported.id)).toBe(true);
   expect(readFileSync(repo.resolveAssetPath(imported.id))).toEqual(bytes);expect(await repo.verifyAssets()).toEqual([]);
   repo.redo(repo.snapshot().revision,"redo-return");expect(repo.snapshot().film.candidates).toHaveLength(2);
   await expect(dispatchImageJob(repo,request,tools,{...deps,verifyCreditOnly:()=>proof})).rejects.toThrow();
   expect(transport).toHaveBeenCalledTimes(1);expect(ledger.find(request.id)?.state).toBe("candidate");
   // Valid header but corrupt image cannot create a second candidate or invalidate prior selection.
   const corrupt=prepareImageJob(repo,model,input,1000);returned=Buffer.from([137,80,78,71,13,10,26,10,1,2,3]);
   await expect(dispatchImageJob(repo,corrupt,tools,{...deps,approval:{...deps.approval!,requestId:corrupt.id},verifyCreditOnly:()=>({...proof,requestId:corrupt.id})})).rejects.toThrow();
   expect(repo.snapshot().film.candidates).toHaveLength(2);
   expect(repo.snapshot().film.adoptions[0]?.candidateId).toBe("manual");
   const stale=prepareImageJob(repo,model,input,1000);edit(repo,{type:"editScript",scriptText:"新的原文"});
   await expect(dispatchImageJob(repo,stale,tools,{...deps,approval:{...deps.approval!,requestId:stale.id},verifyCreditOnly:()=>({...proof,requestId:stale.id})})).rejects.toThrow("当前后端");
   expect(transport).toHaveBeenCalledTimes(2);
  }finally{repo.close();ledger.close();rmSync(root,{recursive:true,force:true});}
 },30000);
 }
});
