import {fixedOperatorModel} from "./operator-promo";
import {projectHeaders} from "./project-header";
import { canonicalJson } from "../core/json";
import { z } from "zod";
import { capabilityReason, digest, fundingReason, requestId, sameTarget, type ModelCapability, type PreparedRequest, type Target } from "./contracts";
import type { ExecutionDependencies, ExecutionResult, ImageCandidate } from "./gemini";
import { bounded, transportOnce } from "./http";

export interface OpenAiVisionInput {
  readonly mimeType: "image/jpeg" | "image/png";
  readonly bytes: Uint8Array;
  readonly sha256: string;
}
export type OpenAiInput =
  | { readonly task: "director" | "vision"; readonly prompt: string; readonly schema: Record<string,unknown>; readonly maxOutputTokens: number; readonly images?: readonly OpenAiVisionInput[] }
  | { readonly task: "image"; readonly prompt: string; readonly size: "1024x1024" | "1536x1024" | "1024x1536"; readonly quality:"low"|"medium"|"high" };

function validImage(bytes: Uint8Array, type: string): boolean {
  const b=Buffer.from(bytes);
  return type==="image/png"? b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) :
    type==="image/jpeg"&&b.length>=4&&b[0]===255&&b[1]===216&&b[b.length-2]===255&&b[b.length-1]===217;
}
export function prepareOpenAiRequest(cap:ModelCapability,target:Target,attemptId:string,input:OpenAiInput,now=Date.now()):PreparedRequest {
  const scope=cap.scope;
  if (scope.provider!=="openai"||scope.apiVersion!=="v1") throw new Error("当前不是正式 OpenAI API 账户。");
  if(scope.operatorPromoOnly&&(input.task!=="director"||!scope.organizationId||!fixedOperatorModel(scope.model,scope.modelVersion)))throw Error("独立核证仅支持正式 OpenAI 标准文本导演。");
  const why=capabilityReason(cap,scope,input.task,now);
  if(why) throw new Error(why);
  if(![target.projectId,target.targetId,target.revision,attemptId,input.prompt].every(v=>typeof v==="string"&&v.trim())) throw new Error("生成请求缺少工程、修订、尝试标识或提示词。");
  let payload:object;
  if(input.task==="image"){
    if(!["1024x1024","1536x1024","1024x1536"].includes(input.size)||!["low","medium","high"].includes(input.quality)) throw new Error("图片尺寸或质量设置无效。");
    // Image API does not echo an actual serving model revision; require an
    // explicitly reviewed model ID and label output with requested model only.
    if(scope.modelVersion!==scope.model) throw new Error("生图请求缺少已批准的明确模型 ID。");
    payload={model:scope.model,prompt:input.prompt,size:input.size,quality:input.quality,n:1,output_format:"png"};
  }else{
    if(!Number.isSafeInteger(input.maxOutputTokens)||input.maxOutputTokens<=0||input.schema.type!=="object"||input.schema.additionalProperties!==false) throw new Error("结构化请求必须包含对象 JSON schema、additionalProperties:false 和输出上限。");
    const images=input.images??[];
    if(input.task==="vision"?!images.length:images.length>0) throw new Error("视觉任务必须包含实际已批准图片；导演文本模式不隐式上传素材。");
    let size=0;
    const media=images.map(r=>{
      const b=Buffer.from(r.bytes);size+=b.length;
      if(size>16*1024*1024||digest(b)!==r.sha256||!validImage(b,r.mimeType)) throw new Error("视觉输入图片摘要、类型或大小无效。");
      return {type:"input_image",image_url:`data:${r.mimeType};base64,${b.toString("base64")}`,detail:"high"};
    });
    payload={model:scope.model,input:[{role:"user",content:[{type:"input_text",text:input.prompt},...media]}],
      max_output_tokens:input.maxOutputTokens,text:{format:{type:"json_schema",name:"aivora_result",strict:true,schema:input.schema}},store:false,...(scope.operatorPromoOnly?{service_tier:"default"}:{})};
  }
  const request={task:input.task,scope:Object.freeze({...scope}),target:Object.freeze({...target}),attemptId,body:canonicalJson(payload)};
  return Object.freeze({...request,id:requestId(request)});
}
const textResponse=z.object({
  id:z.string().min(1),model:z.string().min(1),status:z.literal("completed"),
  output:z.array(z.object({type:z.string(),role:z.string().optional(),status:z.string().optional(),
    content:z.array(z.object({type:z.string(),text:z.string().optional()})).optional()})),
});
const imageResponse=z.object({data:z.array(z.object({b64_json:z.string().min(1)})).length(1)});
export async function executeOpenAiText<T>(request:PreparedRequest,deps:ExecutionDependencies,validate:(unknownValue:unknown)=>T):Promise<ExecutionResult<T>>{
  if(request.task!=="director"&&request.task!=="vision") throw new Error("任务类型不匹配。");
  return execute(request,deps,"responses",raw=>{
    const candidate=textResponse.safeParse(raw);
    if(!candidate.success||candidate.data.model!==request.scope.modelVersion)throw new Error("模型版本或状态不符合批准。");
    const messages=candidate.data.output.filter(o=>o.type==="message"&&o.role==="assistant");
    if(messages.length!==1||messages[0]?.status!=="completed"||messages[0]?.content?.some(p=>p.type!=="output_text"))throw new Error("结构化响应未完整结束或包含拒绝。");
    const text=messages[0].content?.map(p=>p.text??"").join("")??"";
    try{
      const payload:unknown=JSON.parse(text),payloadSha256=digest(canonicalJson(payload));
      return {value:validate(payload),responseId:candidate.data.id,payloadSha256};
    }
    catch{throw new Error("返回未通过本地业务校验。");}
  });
}
export async function executeOpenAiImage(request:PreparedRequest,deps:ExecutionDependencies):Promise<ExecutionResult<ImageCandidate>>{
  if(request.task!=="image")throw new Error("任务类型不匹配。");
  return execute(request,deps,"images/generations",(raw,response)=>{
    const parsed=imageResponse.safeParse(raw);
    const responseId=response.headers.get("x-request-id");
    if(!parsed.success||!responseId)throw new Error("生图响应缺少候选或厂商回执。");
    const data=parsed.data.data[0]!.b64_json;
    const bytes=Buffer.from(data,"base64");
    if(bytes.toString("base64")!==data||!validImage(bytes,"image/png"))throw new Error("生图响应 PNG 格式无效。");
    return {value:{mimeType:"image/png" as const,bytes,digest:digest(bytes)},responseId};
  });
}
async function execute<T>(
  request:PreparedRequest,deps:ExecutionDependencies,endpoint:"responses"|"images/generations",
  decode:(raw:unknown,response:Response)=>{value:T;responseId:string;payloadSha256?:string},
):Promise<ExecutionResult<T>>{
  request=Object.freeze({...request,scope:Object.freeze({...request.scope}),target:Object.freeze({...request.target})});
  const {id,...payload}=request;
  if(requestId(payload)!==id||request.scope.provider!=="openai"||request.scope.apiVersion!=="v1")throw new Error("请求内容或供应商已变化。");
  const body=JSON.parse(request.body) as Record<string,unknown>;
  const operator=request.scope.operatorPromoOnly===true;
  if(operator&&(request.task!=="director"||!request.scope.organizationId||!fixedOperatorModel(request.scope.model,request.scope.modelVersion)||body.service_tier!=="default"))throw Error("独立核证必须明确标准服务档位。");
  const allowed=endpoint==="responses"?["model","input","max_output_tokens","text","store",...(operator?["service_tier"]:[])]:["model","prompt","size","quality","n","output_format"];
  if(body.model!==request.scope.model||Object.keys(body).some(k=>!allowed.includes(k))||
      (endpoint==="responses"&&body.store!==false)||(endpoint==="images/generations"&&(body.n!==1||body.output_format!=="png"))) throw new Error("请求不是已批准的正式单次协议。");
  const now=deps.now??Date.now;
  const current=()=>{
    const cap=deps.currentCapability(request.task);
    const target=deps.currentTarget(request.target.targetId);
    return !!cap&&!capabilityReason(cap,request.scope,request.task,now())&&!!target&&sameTarget(target,request.target);
  };
  if(!current())throw new Error("账户或源修订不匹配。");
  if(deps.signal?.aborted)throw new Error("请求已取消，未派发。");
  if(!Number.isSafeInteger(deps.timeoutMs)||deps.timeoutMs<=0||deps.timeoutMs>2_147_483_647)throw new Error("超时设置无效。");
  const proof=(operator?deps.verifyOperatorPromoOnly?.(request):deps.verifyCreditOnly?.(request))??null;
  const why=fundingReason(request,deps.approval,proof,now());
  if(why||!proof)throw new Error(why??"无可信赠金证明。");
  const secret=deps.resolveCredential(request.scope);
  if(!secret?.trim())throw new Error("当前账户没有可用密钥。");
  if(!current())throw new Error("账户或源修订已改变。");
  const final=fundingReason(request,deps.approval,proof,now());
  if(final)throw new Error(final);
  if(deps.signal?.aborted)throw new Error("请求已取消，未派发。");
  deps.ledger.reserve(request,proof);
  let state:"candidate"|"stale"|"uncertain"="uncertain";
  let responseId:string|null=null,payloadSha256:string|null=null;
  try{
    return await bounded(deps,async signal=>{
      // The synchronous SQLite reservation may have waited for another writer.
      // Recheck the single-use operator grant at the actual send boundary.
      if(operator&&(!current()||fundingReason(request,deps.approval,proof,now())||signal.aborted))
        throw Error("独立操作员授权在账本保留后已失效，未派发，禁止自动重试。");
      const response=await transportOnce(deps,signal,`https://api.openai.com/v1/${endpoint}`,{
        Authorization:`Bearer ${secret}`,...projectHeaders(request.scope.remoteProjectId,secret,request.scope.organizationId),"Content-Type":"application/json",
        ...(request.scope.organizationId?{"OpenAI-Organization":request.scope.organizationId}:{}),
      },"POST",request.body);
      responseId=response.headers.get("x-request-id");
      if(request.scope.organizationId&&response.headers.get("openai-organization")!==request.scope.organizationId)
        throw Error("OpenAI 响应组织不符，未采用结果。");
      const raw:unknown=await response.json();
      if(operator&&(!raw||typeof raw!=="object"||(raw as {service_tier?:unknown}).service_tier!=="default"))throw Error("OpenAI 响应未证明标准服务档位，未采用结果并保留待核账本。");
      if(signal.aborted)throw new Error("请求已取消或超时。");
      const parsed=decode(raw,response); responseId=parsed.responseId;
      if(!current()){state="stale";return {kind:"stale",requestId:id,responseId};}
      payloadSha256=parsed.payloadSha256??null;
      state="candidate";
      return {kind:"candidate",requestId:id,scope:request.scope,target:request.target,responseId,candidate:parsed.value};
    });
  }finally{deps.ledger.finish(id,state,responseId,payloadSha256);}
}
