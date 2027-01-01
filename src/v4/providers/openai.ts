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
const responseEnvelope = z.object({
  id: z.string().regex(/\S/), model: z.string().regex(/\S/), status: z.string().regex(/\S/),
  incomplete_details: z.object({ reason: z.string().nullish() }).nullish(),
  error: z.unknown(), output: z.unknown(),
});
const responseOutput = z.array(z.object({
  type: z.string(), role: z.string().optional(), status: z.string().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
}));

// Use only local messages. Provider errors, refusals and JSON parser exceptions can contain project data.
function unusable(task: PreparedRequest["task"], reason: string): never {
  const result = task === "vision" ? "不能采纳为审片意见" : "不能采纳为导演方案";
  throw new Error(`${reason}${result}。费用待核，未自动重发。`);
}

function readStructuredResponse(raw: unknown, request: PreparedRequest) {
  const { task } = request;
  const parsed = responseEnvelope.safeParse(raw);
  if (!parsed.success) unusable(task, "OpenAI 响应格式异常，请核对回执、模型和状态字段。");
  const { id, model, status, incomplete_details: details, error, output } = parsed.data;
  // A truncated response may contain no message at all, or even a parseable partial answer.
  if (status === "incomplete") {
    if (details?.reason === "max_output_tokens") {
      unusable(task, "OpenAI 已达到输出上限（max_output_tokens），回复不完整。请缩小任务范围或重新评估输出上限和预算。");
    }
    if (details?.reason === "content_filter") {
      unusable(task, "OpenAI 安全过滤中止了输出，请核对所选内容。");
    }
    unusable(task, "OpenAI 回复不完整，未提供可识别的中止原因。");
  }
  if (status === "queued" || status === "in_progress") unusable(task, "OpenAI 任务仍在排队或处理中，请先核对原请求。");
  if (status === "failed") unusable(task, "OpenAI 报告任务失败，请核对原请求。");
  if (status === "cancelled") unusable(task, "OpenAI 报告任务已取消。");
  if (status !== "completed" || details != null || error != null) {
    unusable(task, "OpenAI 响应状态异常，无法确认任务已完成。");
  }
  if (model !== request.scope.modelVersion) unusable(task, "OpenAI 返回的模型版本与批准版本不一致，请核对模型设置。");

  const items = responseOutput.safeParse(output);
  if (!items.success) unusable(task, "OpenAI 输出列表格式异常。");
  const messages = items.data.filter(item => item.type === "message");
  if (messages.some(message => message.content?.some(part => part.type === "refusal"))) {
    unusable(task, "OpenAI 模型拒绝回答，请核对任务内容。");
  }
  const message = messages[0];
  if (messages.length !== 1 || message?.role !== "assistant") unusable(task, "OpenAI 未返回唯一的助手消息。");
  if (message.status !== "completed") unusable(task, "OpenAI 助手消息未完整结束。");
  if (!message.content?.length || message.content.some(part => part.type !== "output_text" || typeof part.text !== "string")) {
    unusable(task, "OpenAI 助手消息缺少正文或含无法识别的内容。");
  }
  const text = message.content.map(part => part.text).join("");
  if (!text.trim()) unusable(task, "OpenAI 助手消息正文为空。");
  let payload: unknown;
  try { payload = JSON.parse(text); }
  catch { unusable(task, "OpenAI 回复正文不是有效的结构化 JSON。"); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    unusable(task, "OpenAI 回复的结构不符合要求，须为 JSON 对象。");
  }
  return { id, payload };
}
const imageResponse=z.object({data:z.array(z.object({b64_json:z.string().min(1)})).length(1)});
export async function executeOpenAiText<T>(request:PreparedRequest,deps:ExecutionDependencies,validate:(unknownValue:unknown)=>T):Promise<ExecutionResult<T>>{
  if(request.task!=="director"&&request.task!=="vision") throw new Error("任务类型不匹配。");
  return execute(request,deps,"responses",raw=>{
    const { id, payload } = readStructuredResponse(raw, request);
    try {
      const payloadSha256 = digest(canonicalJson(payload));
      return { value: validate(payload), responseId: id, payloadSha256 };
    } catch (error) {
      if (error instanceof z.ZodError) unusable(request.task, "返回未通过本地业务校验，OpenAI 回复字段不符合所要求的结构。");
      if (request.task === "vision") unusable(request.task, "返回未通过本地业务校验，请核对观察范围和引用的帧。");
      // director-job uses this exact message to surface a local scene location conflict.
      throw new Error("返回未通过本地业务校验。");
    }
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
      let raw: unknown;
      try { raw = await response.json(); }
      catch {
        if (endpoint === "responses") unusable(request.task, "无法读取 OpenAI 响应，请核对返回的 JSON 格式。");
        throw new Error("无法读取 OpenAI 生图响应，请核对返回的 JSON 格式。");
      }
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
