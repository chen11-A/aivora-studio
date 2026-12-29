import { randomUUID } from "node:crypto";
import { mkdtemp,writeFile,rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { prepareVoiceBinding,isVoiceBindingCurrent,type VoiceBinding,type VoiceSelector,type GeneratedVoiceCandidate,type ProjectRepository,type ProjectAsset } from "../core";
import { executeGoogleSpeech,prepareGoogleSpeechRequest,type ExecutionDependencies,type ExecutionResult,type ModelCapability,type PreparedRequest } from "../providers";
import { digest } from "../providers/contracts";
import { importMedia,type MediaTools } from "../media";
import type { TimelineDocument } from "../timeline";

type Repo=ProjectRepository<TimelineDocument>;
export type VoiceJobInput=VoiceSelector & {readonly voice:string;readonly style:string};
export type VoiceJobDependencies=Omit<ExecutionDependencies,"currentTarget">;
const prepared=new WeakMap<PreparedRequest,{binding:VoiceBinding;voice:string;style:string}>();
/** Only the selected source/approved subtitle variant is spoken; voice/style are explicit, no cloning. */
export function prepareVoiceJob(repo:Repo,capability:ModelCapability,input:VoiceJobInput,now=Date.now()):PreparedRequest {
 const binding=prepareVoiceBinding(repo.snapshot(),input);
 const target={projectId:binding.projectId,targetId:binding.selector.beatId,revision:binding.bindingId};
 const request=prepareGoogleSpeechRequest(capability,target,randomUUID(),{text:binding.spokenText,voice:input.voice,style:input.style},now);
 prepared.set(request,{binding,voice:input.voice,style:input.style});
 return request;
}
export async function dispatchVoiceJob(repo:Repo,request:PreparedRequest,tools:MediaTools,deps:VoiceJobDependencies):Promise<ExecutionResult<GeneratedVoiceCandidate>> {
 const entry=prepared.get(request);
 if(!entry||!isVoiceBindingCurrent(repo.snapshot(),entry.binding))throw Error("配音请求不是当前后端准备的原文版本。");
 const result=await executeGoogleSpeech(request,{...deps,currentTarget:id=>id===entry.binding.selector.beatId&&isVoiceBindingCurrent(repo.snapshot(),entry.binding)?request.target:null});
 if(result.kind!=="candidate")return result;
 const audio=result.candidate;
 if(audio.bytes.byteLength>16*1024*1024||digest(audio.bytes)!==audio.digest)throw Error("配音回片大小或摘要无效。");
 const receipt=deps.ledger.find(request.id);if(!receipt)throw Error("真实配音回执缺失。");
 const temp=await mkdtemp(join(tmpdir(),"aivora-voice-return-"));
 try {
   const path=join(temp,"配音候选-"+request.id+".wav");
   await writeFile(path,audio.bytes,{flag:"wx"});
   const imported=await importMedia(path,repo.projectDir,tools,deps.signal);
   if(imported.sha256!==audio.digest||imported.kind!=="audio"||imported.probe.audio?.sampleRate!==24000||
     imported.probe.audio.channels!==1||imported.probe.audio.startTick!==0||imported.durationTick!==audio.sampleCount*10)throw Error("实际 WAV 解码采样、摘要或时间与返回证据不符。");
   const {id,kind,name,relativePath,sha256,byteLength,durationTick}=imported;
   const asset:ProjectAsset={id,kind,name,relativePath,sha256,byteLength,durationTick};
   // If the script/episode changed during import, record remains discoverable as stale, never placed.
   const candidate=repo.saveGeneratedVoiceCandidate({requestId:request.id,responseId:result.responseId,model:request.scope.model,
     binding:entry.binding,voice:entry.voice,style:entry.style,asset,sampleRate:audio.sampleRate,sampleCount:audio.sampleCount,disclosure:audio.disclosure},receipt);
   if(candidate.status==="stale")return {kind:"stale",requestId:result.requestId,responseId:result.responseId};
   return {...result,candidate};
 }finally{await rm(temp,{recursive:true,force:true});}
}
