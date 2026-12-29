import { z } from "zod";
import { canonicalJson } from "../core/json";
import { requireTick } from "../timeline/time";
import { fundingReason,DispatchLedger,type Approval,type CreditEvidence,type PreparedRequest,type ProviderScope,type Target } from "../providers";
import { digest,requestId,sameScope,sameTarget,validScope } from "../providers/contracts";
import { bounded,transportOnce,type NetworkDependencies } from "../providers/http";
import { assertApprovedSpeechAudio,type ApprovedSpeechAudio,MAX_CLIP_TICKS } from "./audio";
import { parseSpeechEvidence,type ExpectedTurn,type SpeechEvidence,type SpeechPlacement } from "./evidence";

export const TRANSCRIBE_MODEL="gemini-transcribe-1";
export interface TranscriptionCapability{
  readonly scope:ProviderScope;
  readonly task:"transcription";
  readonly sourceUrl:string;
  readonly status:"verified"|"unknown"|"unsupported";
  readonly checkedAt:number;
  readonly expiresAt:number;
  readonly wordTimestamps:boolean;
  readonly diarization:boolean;
}
export interface TranscriptionInput{
  readonly audio:ApprovedSpeechAudio;
  readonly placement:SpeechPlacement;
  readonly expectedTurns:readonly ExpectedTurn[];
  readonly diarization:boolean;
  readonly languageCodes?:readonly string[];
}
interface Basis{
  readonly audioSha256:string;
  readonly audioByteLength:number;
  readonly sampleRate:number;
  readonly sampleCount:number;
  readonly placement:SpeechPlacement;
  readonly expectedTurns:readonly ExpectedTurn[];
  readonly diarizationRequested:boolean;
  readonly languageCodes:readonly string[];
}
export interface PreparedTranscription{
  readonly request:PreparedRequest;
  readonly basis:Basis;
  readonly attemptId:string;
}
export interface TranscriptionDependencies extends NetworkDependencies{
  readonly ledger:DispatchLedger;
  readonly currentCapability:()=>TranscriptionCapability|null;
  readonly currentTarget:(targetId:string)=>Target|null;
  readonly currentBasis:(prepared:PreparedTranscription)=>boolean;
  readonly approval:Approval|null;
  readonly verifyCreditOnly?:(request:PreparedRequest)=>CreditEvidence|null;
  readonly resolveCredential:(scope:ProviderScope)=>string|null;
  readonly now?:()=>number;
}
export interface TranscriptionResult{
  readonly kind:"candidate"|"stale";
  readonly requestId:string;
  readonly responseId:string;
  readonly evidence:SpeechEvidence;
}
function capReason(cap:TranscriptionCapability,scope:ProviderScope,diarization:boolean,now:number):string|null{
  if(cap.task!=="transcription"||!validScope(scope)||!sameScope(cap.scope,scope)||(scope.provider??"google")!=="google"||
      scope.apiVersion!=="v1beta"||scope.model!==TRANSCRIBE_MODEL||scope.modelVersion!==TRANSCRIBE_MODEL)return "ASR 账户、官方模型版本或任务不匹配。";
  if(cap.status!=="verified"||!cap.sourceUrl?.trim()||!Number.isFinite(cap.checkedAt)||!Number.isFinite(cap.expiresAt)||
    cap.checkedAt>now||cap.expiresAt<=now||!cap.wordTimestamps||(diarization&&!cap.diarization))return "ASR 账户词时间或说话人分离能力尚未验证。";
  return null;
}
function checkPosition(placement:SpeechPlacement,duration:number):void{
  requireTick(placement.timelineStartTick,"时间线音频入点");
  requireTick(placement.clipDurationTick,"音频区间");
  requireTick(placement.sourceInTick??0,"原音频入点");
  if(placement.clipDurationTick!==duration||duration<=0||duration>MAX_CLIP_TICKS||
    !Number.isSafeInteger(placement.timelineStartTick+duration)||!Number.isSafeInteger((placement.sourceInTick??0)+duration))
    throw new Error("只允许上传与已批准剪辑区间完全一致的独立音频短段。");
}
const preparedByBackend=new WeakSet<PreparedTranscription>();
function basisAttempt(attemptId:string,basis:Basis):string{return attemptId+":"+digest(canonicalJson(basis));}
export function prepareTranscription(cap:TranscriptionCapability,target:Target,attemptId:string,input:TranscriptionInput,now=Date.now()):PreparedTranscription{
  const reason=capReason(cap,cap.scope,input.diarization,now);
  if(reason)throw new Error(reason);
  assertApprovedSpeechAudio(input.audio);checkPosition(input.placement,input.audio.durationTick);
  if(![target.projectId,target.targetId,target.revision,attemptId].every(v=>typeof v==="string"&&v.trim()))throw new Error("缺少 ASR 来源、尝试 ID 或工程修订。");
  const lines=input.expectedTurns.map(t=>Object.freeze({...t}));
  if(lines.some(t=>![t.lineId,t.characterId,t.text].every(v=>typeof v==="string"&&v.trim()))||new Set(lines.map(t=>t.lineId)).size!==lines.length)throw new Error("源台词身份无效或重复。");
  const languageCodes=Object.freeze([...(input.languageCodes??[])]);
  if(languageCodes.length>93||languageCodes.some(v=>typeof v!=="string"||!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(v)))throw new Error("语言代码格式无效。");
  const basis=Object.freeze({audioSha256:input.audio.sha256,audioByteLength:input.audio.byteLength,sampleRate:input.audio.sampleRate,sampleCount:input.audio.sampleCount,
    placement:Object.freeze({...input.placement}),expectedTurns:Object.freeze(lines),diarizationRequested:input.diarization,languageCodes});
  // Official Gemini Transcribe: verbatim mode, no smart editing and no prompt
  // from expected dialogue. Only the explicitly selected audio is transmitted.
  const body=canonicalJson({model:TRANSCRIBE_MODEL,input:[{type:"audio",data:input.audio.data,mime_type:"audio/wav"}],
    generation_config:{transcription_config:{language_codes:languageCodes,mode:{type:"verbatim",timestamp_granularities:["word"],...(input.diarization?{diarization_mode:"speaker"}:{})}}},
    background:false,stream:false,store:false});
  // Existing execution ledger groups audio tasks under "speech". This is ASR
  // (separate capability and wire), never a TTS dispatch or fallback.
  const requestPayload={task:"speech" as const,scope:Object.freeze({...cap.scope}),target:Object.freeze({...target}),
    attemptId:basisAttempt(attemptId,basis),body};
  const request=Object.freeze({...requestPayload,id:requestId(requestPayload)});
  const prepared=Object.freeze({request,basis,attemptId});
  preparedByBackend.add(prepared);
  return prepared;
}
const wire=z.object({
  model:z.literal(TRANSCRIBE_MODEL),input:z.tuple([z.object({type:z.literal("audio"),mime_type:z.literal("audio/wav"),data:z.string().min(1)}).strict()]),
  generation_config:z.object({transcription_config:z.object({language_codes:z.array(z.string()),
    mode:z.object({type:z.literal("verbatim"),timestamp_granularities:z.tuple([z.literal("word")]),diarization_mode:z.literal("speaker").optional()}).strict(),
  }).strict()}).strict(),background:z.literal(false),stream:z.literal(false),store:z.literal(false),
}).strict();
function checkedPrepared(prepared:PreparedTranscription):void{
  const {request,basis}=prepared;
  const {id,...payload}=request;
  if(request.task!=="speech"||requestId(payload)!==id||request.attemptId!==basisAttempt(prepared.attemptId,basis))throw new Error("ASR 已授权请求内容或本地来源发生变化。");
  const checked=wire.safeParse(JSON.parse(request.body));
  if(!checked.success||canonicalJson(checked.data.generation_config.transcription_config.language_codes)!==canonicalJson(basis.languageCodes)||
    Boolean(checked.data.generation_config.transcription_config.mode.diarization_mode)!==basis.diarizationRequested)throw new Error("ASR 请求不是正式逐字识别协议。");
  const data=checked.data.input[0].data,bytes=Buffer.from(data,"base64");
  if(bytes.toString("base64")!==data||digest(bytes)!==basis.audioSha256||bytes.length!==basis.audioByteLength)throw new Error("ASR 已批准音频摘要不符。");
  checkPosition(basis.placement,basis.placement.clipDurationTick);
}
/** Uses the same global credit-only authorization, reserve, no-retry transport
 * and final settlement contract as the other providers. No backend proof => no POST. */
export async function executeTranscription(value:PreparedTranscription,deps:TranscriptionDependencies):Promise<TranscriptionResult>{
  // Detach nested user-facing metadata from any mutation while the provider runs.
  if(!preparedByBackend.has(value))throw new Error("必须由后台基于本次已解码音频准备 ASR 请求。");
  const detached=structuredClone(value);
  const prepared:PreparedTranscription=Object.freeze({attemptId:detached.attemptId,
    request:Object.freeze({...detached.request,scope:Object.freeze(detached.request.scope),target:Object.freeze(detached.request.target)}),
    basis:Object.freeze({...detached.basis,placement:Object.freeze(detached.basis.placement),expectedTurns:Object.freeze(detached.basis.expectedTurns.map(t=>Object.freeze(t))),languageCodes:Object.freeze(detached.basis.languageCodes)})});
  checkedPrepared(prepared);
  const {request,basis}=prepared, now=deps.now??Date.now;
  const current=()=>{
    const cap=deps.currentCapability(),target=deps.currentTarget(request.target.targetId);
    return !!cap&&!capReason(cap,request.scope,basis.diarizationRequested,now())&&!!target&&sameTarget(target,request.target)&&deps.currentBasis(prepared);
  };
  if(!current())throw new Error("ASR 当前账户、源音频或脚本修订已变化。");
  if(!Number.isSafeInteger(deps.timeoutMs)||deps.timeoutMs<=0||deps.timeoutMs>2_147_483_647)throw new Error("超时设置无效。");
  if(deps.signal?.aborted)throw new Error("请求已取消，未派发。");
  const proof=deps.verifyCreditOnly?.(request)??null;
  const why=fundingReason(request,deps.approval,proof,now());
  if(why||!proof)throw new Error(why??"无可信赠金证明。");
  const secret=deps.resolveCredential(request.scope);
  if(!secret?.trim())throw new Error("当前账户没有可用密钥。");
  if(!current())throw new Error("ASR 当前账户、源音频或脚本修订已变化。");
  const final=fundingReason(request,deps.approval,proof,now());
  if(final)throw new Error(final);
  if(deps.signal?.aborted)throw new Error("请求已取消，未派发。");
  deps.ledger.reserve(request,proof);
  let state:"candidate"|"stale"|"uncertain"="uncertain",responseId:string|null=null;
  try{
    return await bounded(deps,async signal=>{
      const res=await transportOnce(deps,signal,"https://generativelanguage.googleapis.com/v1beta/interactions",
        {"x-goog-api-key":secret,"Content-Type":"application/json"},"POST",request.body);
      const raw:unknown=await res.json();
      if(signal.aborted)throw new Error("请求已取消或超时。");
      const receipt=z.object({id:z.string().min(1)}).safeParse(raw);
      if(receipt.success)responseId=receipt.data.id;
      const evidence=parseSpeechEvidence(raw,{...basis,requestedModel:request.scope.model});
      responseId=evidence.responseId;
      state=current()?"candidate":"stale";
      return {kind:state,requestId:request.id,responseId,evidence};
    });
  }finally{deps.ledger.finish(request.id,state,responseId);}
}
