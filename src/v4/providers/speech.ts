import { canonicalJson } from "../core/json";
import { z } from "zod";
import { capabilityReason,digest,fundingReason,requestId,sameTarget,type ModelCapability,type PreparedRequest,type Target } from "./contracts";
import type { ExecutionDependencies,ExecutionResult } from "./gemini";
import { bounded,transportOnce } from "./http";

export interface GoogleSpeechInput {
  readonly text:string;
  readonly voice:string;
  readonly style:string;
}
export interface SpeechCandidate {
  readonly mimeType:"audio/wav";
  readonly bytes:Uint8Array;
  readonly digest:string;
  readonly sampleRate:24000;
  readonly sampleCount:number;
  readonly disclosure:"AI-generated";
}
const models=["gemini-3.8-flash-tts","gemini-3.8-flash-lite-tts"];
function approvedVoice(cap:ModelCapability,voice:string):boolean{
  return !!cap.speechVoices?.includes(voice)&&/^[a-zA-Z]+$/.test(voice);
}
export function prepareGoogleSpeechRequest(cap:ModelCapability,target:Target,attemptId:string,input:GoogleSpeechInput,now=Date.now()):PreparedRequest{
  const scope=cap.scope;
  const reason=capabilityReason(cap,scope,"speech",now);
  if(reason)throw new Error(reason);
  if(!models.includes(scope.model)||scope.model!==scope.modelVersion||(scope.provider??"google")!=="google")throw new Error("语音模型不是本版本已实现的 Gemini TTS ID。");
  if(!approvedVoice(cap,input.voice))throw new Error("预设声线未验证；本版本不支持自定义或复制声线。");
  if(![target.projectId,target.targetId,target.revision,attemptId,input.text,input.style].every(v=>typeof v==="string"&&v.trim()))throw new Error("语音请求缺少文本、表演指导或来源。");
  const body=canonicalJson({model:scope.model,
    input:[{type:"user_input",content:[{type:"text",text:input.text,annotations:[{type:"speech_metadata",style:input.style}]}]}],
    response_format:{type:"audio",mime_type:"audio/wav",sample_rate:24000,delivery:"inline"},
    generation_config:{speech_config:[{voice:input.voice}]},background:false,stream:false,store:false});
  const request={task:"speech" as const,scope:Object.freeze({...scope}),target:Object.freeze({...target}),attemptId,body};
  return Object.freeze({...request,id:requestId(request)});
}
const wire=z.object({model:z.string(),input:z.tuple([z.object({type:z.literal("user_input"),content:z.tuple([z.object({
  type:z.literal("text"),text:z.string().min(1),annotations:z.tuple([z.object({type:z.literal("speech_metadata"),style:z.string()}).strict()]),
}).strict()])}).strict()]),response_format:z.object({type:z.literal("audio"),mime_type:z.literal("audio/wav"),sample_rate:z.literal(24000),delivery:z.literal("inline")}).strict(),
  generation_config:z.object({speech_config:z.tuple([z.object({voice:z.string()}).strict()])}).strict(),background:z.literal(false),stream:z.literal(false),store:z.literal(false)}).strict();
const responseSchema=z.object({id:z.string().min(1),model:z.string(),status:z.literal("completed"),steps:z.array(z.object({
  type:z.string(),content:z.array(z.object({type:z.string(),data:z.string().optional(),mime_type:z.string().optional()})).optional(),
}))});
function wavSamples(bytes:Buffer):number{
  if(bytes.length<44||bytes.toString("ascii",0,4)!=="RIFF"||bytes.toString("ascii",8,12)!=="WAVE"||bytes.readUInt32LE(4)+8!==bytes.length)throw new Error("语音回片不是完整 WAV。");
  let fmt=false,count=0;
  for(let i=12;i+8<=bytes.length;){
    const type=bytes.toString("ascii",i,i+4),size=bytes.readUInt32LE(i+4),start=i+8;
    if(start+size>bytes.length)throw new Error("语音回片 WAV 块被截断。");
    if(type==="fmt "){
      if(size<16||bytes.readUInt16LE(start)!==1||bytes.readUInt16LE(start+2)!==1||bytes.readUInt32LE(start+4)!==24000||bytes.readUInt16LE(start+14)!==16)throw new Error("语音样本格式与指定 24kHz 单声道 PCM 不符。");
      fmt=true;
    }
    if(type==="data"){if(size%2!==0||count)throw new Error("语音 PCM 数据不完整。");count=size/2;}
    i=start+size+(size%2);
  }
  if(!fmt||!count)throw new Error("语音回片没有完整 PCM 数据。");
  return count;
}
/** Single-speaker prebuilt voice, exact transcript vs separate style metadata.
 * Returns WAV candidate only; it does not prove correct spoken text/acting. */
export async function executeGoogleSpeech(request:PreparedRequest,deps:ExecutionDependencies):Promise<ExecutionResult<SpeechCandidate>>{
  request=Object.freeze({...request,scope:Object.freeze({...request.scope}),target:Object.freeze({...request.target})});
  const {id,...payload}=request;
  const parsed=wire.safeParse(JSON.parse(request.body));
  if(request.task!=="speech"||requestId(payload)!==id||!parsed.success||!models.includes(request.scope.model)||request.scope.model!==request.scope.modelVersion||
      parsed.data.model!==request.scope.model||(request.scope.provider??"google")!=="google"||request.scope.apiVersion!=="v1beta")throw new Error("语音请求内容或正式 API 路线无效。");
  const body=parsed.data,now=deps.now??Date.now;
  const current=()=>{
    const cap=deps.currentCapability("speech"),target=deps.currentTarget(request.target.targetId);
    return !!cap&&!capabilityReason(cap,request.scope,"speech",now())&&approvedVoice(cap,body.generation_config.speech_config[0].voice)&&!!target&&sameTarget(target,request.target);
  };
  if(!current())throw new Error("声线、账户或源修订已变化。");
  if(deps.signal?.aborted)throw new Error("请求已取消，未派发。");
  if(!Number.isSafeInteger(deps.timeoutMs)||deps.timeoutMs<=0||deps.timeoutMs>2_147_483_647)throw new Error("超时设置无效。");
  const proof=deps.verifyCreditOnly?.(request)??null,why=fundingReason(request,deps.approval,proof,now());
  if(why||!proof)throw new Error(why??"无可信赠金证明。");
  const secret=deps.resolveCredential(request.scope);
  if(!secret?.trim())throw new Error("当前账户没有可用密钥。");
  if(!current())throw new Error("声线、账户或源修订已变化。");
  const final=fundingReason(request,deps.approval,proof,now());if(final)throw new Error(final);
  if(deps.signal?.aborted)throw new Error("请求已取消，未派发。");
  deps.ledger.reserve(request,proof);
  let state:"candidate"|"stale"|"uncertain"="uncertain",responseId:string|null=null;
  try{
    return await bounded(deps,async signal=>{
      const response=await transportOnce(deps,signal,"https://generativelanguage.googleapis.com/v1beta/interactions",{
        "x-goog-api-key":secret,"Content-Type":"application/json"},"POST",request.body);
      const raw:unknown=await response.json();
      if(signal.aborted)throw new Error("请求已取消或超时。");
      const identified=z.object({id:z.string().min(1)}).safeParse(raw);if(identified.success)responseId=identified.data.id;
      const decoded=responseSchema.safeParse(raw);
      if(!decoded.success||decoded.data.model!==request.scope.modelVersion)throw new Error("语音回执模型或状态不符。");
      const audio=decoded.data.steps.filter(s=>s.type==="model_output").flatMap(s=>s.content??[]).filter(c=>c.type==="audio");
      if(audio.length!==1||audio[0]?.mime_type!=="audio/wav"||!audio[0]?.data)throw new Error("没有唯一完整的 WAV 候选。");
      const data=audio[0].data,bytes=Buffer.from(data,"base64");
      if(bytes.toString("base64")!==data)throw new Error("语音回片编码无效。");
      const sampleCount=wavSamples(bytes);
      if(!current()){state="stale";return {kind:"stale",requestId:id,responseId:decoded.data.id};}
      state="candidate";
      return {kind:"candidate",requestId:id,scope:request.scope,target:request.target,responseId:decoded.data.id,
        candidate:{mimeType:"audio/wav",bytes,digest:digest(bytes),sampleRate:24000,sampleCount,disclosure:"AI-generated"}};
    });
  }finally{deps.ledger.finish(id,state,responseId);}
}
