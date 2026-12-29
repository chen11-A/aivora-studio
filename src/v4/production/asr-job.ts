import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { prepareSpeechEvidenceBinding,isSpeechBindingCurrent,type SpeechEvidenceBinding,type SpeechBindingSelector,
  type StoredSpeechEvidence,type ProjectRepository } from "../core";
import { readApprovedSpeechAudio,prepareTranscription,executeTranscription,type PreparedTranscription,type TranscriptionCapability,
  type TranscriptionDependencies } from "../speech-align";
import { digest } from "../providers/contracts";
import type { TimelineDocument } from "../timeline";
import type { MediaTools } from "../media";

type Repo=ProjectRepository<TimelineDocument>;
export type SpeechAlignmentInput=SpeechBindingSelector & {readonly diarization:boolean;readonly languageCodes?:readonly string[]};
export type SpeechAlignmentDependencies=Omit<TranscriptionDependencies,"currentTarget"|"currentBasis">;
const prepared=new WeakMap<PreparedTranscription,SpeechEvidenceBinding>();
function current(repo:Repo,binding:SpeechEvidenceBinding):boolean{
 try{
  if(!isSpeechBindingCurrent(repo.snapshot(),binding)||binding.voiceByteLength>16*1024*1024)return false;
  const bytes=readFileSync(repo.resolveAssetPath(binding.voiceAssetId));
  return bytes.byteLength===binding.voiceByteLength&&digest(bytes)===binding.voiceSha256;
 }catch{return false;}
}
/** Prepare precisely the independently placed, whole selected dialogue WAV; no source transcript upload.
 * Returned request is backend-only and has actual decoded audio bytes; UI should review metadata only. */
export async function prepareSpeechAlignmentJob(repo:Repo,capability:TranscriptionCapability,input:SpeechAlignmentInput,
 tools:MediaTools,signal?:AbortSignal,now=Date.now()):Promise<PreparedTranscription>{
 const binding=prepareSpeechEvidenceBinding(repo.snapshot(),input);
 const audio=await readApprovedSpeechAudio(repo.resolveAssetPath(binding.voiceAssetId),binding.voiceSha256,tools,signal);
 if(!current(repo,binding))throw Error("当前原声或字幕依据已变化，请重新准备。");
 const target={projectId:binding.projectId,targetId:binding.lineId,revision:binding.bindingId};
 const request=prepareTranscription(capability,target,randomUUID(),{audio,placement:binding.placement,
   expectedTurns:binding.expectedTurns,diarization:input.diarization,languageCodes:input.languageCodes},now);
 prepared.set(request,binding);
 return request;
}
/** Independently verified proof + approval and only one official ASR dispatch; store real response+ledger
 * receipt as unreviewed evidence. No subtitle, timeline, speaker assignment or word-time invention. */
export async function dispatchSpeechAlignmentJob(repo:Repo,job:PreparedTranscription,deps:SpeechAlignmentDependencies):Promise<StoredSpeechEvidence>{
 const binding=prepared.get(job);
 if(!binding||!current(repo,binding))throw Error("ASR 请求不是当前后端真实音频准备的版本。");
 const result=await executeTranscription(job,{...deps,currentTarget:id=>id===binding.lineId&&isSpeechBindingCurrent(repo.snapshot(),binding)?job.request.target:null,
  currentBasis:()=>current(repo,binding)});
 const receipt=deps.ledger.find(result.requestId);
 if(!receipt)throw Error("ASR 缺少真实供应商账本回执。");
 // Persist actual evidence even for stale cue/selection if the approved audio still verifies.
 // If approved audio is removed or tampered while waiting, existing repository guard refuses persistence;
 // the global ledger remains retained and no request is retried.
 return repo.saveSpeechEvidence(binding,result,receipt);
}
