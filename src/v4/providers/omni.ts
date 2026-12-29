import { canonicalJson } from "../core/json";
import { z } from "zod";
import { capabilityReason, digest, fundingReason, requestId, sameScope, sameTarget, type Approval, type CreditEvidence, type ModelCapability, type PreparedRequest, type ProviderScope, type Target } from "./contracts";
import { bounded, transportOnce, type NetworkDependencies } from "./http";
import { DispatchLedger, type VideoReceipt } from "./ledger";
import { isMp4, OMNI_MODEL_ID } from "./omni-input";

export interface OmniExecutionDependencies extends NetworkDependencies {
  readonly ledger: DispatchLedger;
  readonly currentCapability: (task: "video") => ModelCapability | null;
  readonly currentTarget: (targetId: string) => Target | null;
  readonly approval: Approval | null;
  readonly verifyCreditOnly?: (request: PreparedRequest) => CreditEvidence | null;
  readonly resolveCredential: (scope: ProviderScope) => string | null;
  readonly now?: () => number;
  /** Backend-only inbox persistence before financial receipt terminal; no adoption. */
  readonly persistCandidate?: (value: { requestId: string; responseId: string; candidate: VideoCandidate }) => Promise<"stale" | void>;
}
export interface VideoCandidate {
  readonly mimeType: "video/mp4";
  readonly bytes: Uint8Array;
  readonly digest: string;
  readonly expectedDurationSeconds: number;
  readonly expectedResolution: string;
}
export type OmniJobResult =
  | { readonly kind: "candidate" | "stale"; readonly requestId: string; readonly responseId: string; readonly candidate: VideoCandidate }
  | { readonly kind: "pending" | "unknown" | "failed" | "cancelled" | "cancelled-local" | "closed"; readonly requestId: string; readonly responseId: string | null; readonly message: string };

const ORIGIN = "https://generativelanguage.googleapis.com";
const ID = /^[a-zA-Z0-9_-]+$/;
const MAX_VIDEO_BYTES = 128 * 1024 * 1024;
const content = z.union([
  z.object({ type: z.literal("text"), text: z.string().min(1) }).strict(),
  z.object({ type: z.literal("image"), mime_type: z.enum(["image/png","image/jpeg"]), data: z.string().min(1) }).strict(),
  z.object({ type: z.literal("video"), mime_type: z.literal("video/mp4"), data: z.string().min(1) }).strict(),
]);
const wire = z.object({
  model: z.literal(OMNI_MODEL_ID), input: z.array(content).min(1),
  generation_config: z.object({ video_config: z.object({ task: z.enum(["text_to_video","image_to_video","reference_to_video"]) }).strict() }).strict(),
  response_format: z.object({ type:z.literal("video"), duration: z.string().regex(/^(?:[3-9]|1[0-5])s$/), resolution:z.enum(["360p","720p","1080p","4k"]), aspect_ratio:z.enum(["16:9","9:16"]), delivery:z.literal("uri") }).strict(),
  store:z.literal(true), background:z.literal(false), stream:z.literal(false),
}).strict();
const responseSchema = z.object({
  id:z.string().regex(ID), model:z.literal(OMNI_MODEL_ID),
  status:z.enum(["in_progress","requires_action","completed","failed","cancelled","incomplete","requires_continuation"]),
  steps:z.array(z.object({type:z.string(),content:z.array(z.object({type:z.string(),mime_type:z.string().optional(),data:z.string().optional(),uri:z.string().optional()})).optional()})).default([]),
});
type Interaction = z.infer<typeof responseSchema>;
type PreparedBody = z.infer<typeof wire>;
type OutputExpectation = Pick<PreparedBody,"response_format">;
function recoverRequest(value: PreparedRequest | string, deps: OmniExecutionDependencies): {request:PreparedRequest;body:OutputExpectation} {
  if (typeof value !== "string") {
    const request=Object.freeze({...value,scope:Object.freeze({...value.scope}),target:Object.freeze({...value.target})});
    return {request,body:parsePrepared(request)};
  }
  // Persisted receipt can be queried without the old prompt or old media bytes,
  // even after a source edit. This path never reconstructs a generation POST.
  const receipt=deps.ledger.video(value);
  if(!receipt)throw new Error("没有对应视频请求。");
  const scope=JSON.parse(receipt.scope_json) as ProviderScope;
  const target=JSON.parse(receipt.target_json) as Target;
  const expected=wire.shape.response_format.safeParse(JSON.parse(receipt.expected_json));
  if(!expected.success||scope.model!==OMNI_MODEL_ID||scope.modelVersion!==OMNI_MODEL_ID||scope.apiVersion!=="v1beta"||(scope.provider??"google")!=="google")throw new Error("持久化视频回执格式无效。");
  return {request:{id:value,scope,target,task:"video",attemptId:"",body:""},body:{response_format:expected.data}};
}
function parsePrepared(request: PreparedRequest): PreparedBody {
  const { id, ...payload } = request;
  if (request.task !== "video" || requestId(payload) !== id || request.scope.model !== OMNI_MODEL_ID || request.scope.modelVersion !== OMNI_MODEL_ID ||
      request.scope.apiVersion !== "v1beta" || (request.scope.provider ?? "google") !== "google") throw new Error("视频请求内容或供应商已变化，需重新授权。");
  const parsed = wire.safeParse(JSON.parse(request.body));
  if (!parsed.success) throw new Error("视频请求不符合已实现的正式协议。");
  return parsed.data;
}
function currentScope(request: PreparedRequest, deps: OmniExecutionDependencies, requireVerified: boolean): ModelCapability {
  const cap = deps.currentCapability("video");
  if (!cap || !sameScope(cap.scope, request.scope) || (requireVerified && capabilityReason(cap, request.scope, "video", (deps.now ?? Date.now)()))) {
    throw new Error("当前视频模型或账户凭据已改变，拒绝派发或跨账号查单。");
  }
  return cap;
}
function currentTarget(request: PreparedRequest, deps: OmniExecutionDependencies): boolean {
  const target = deps.currentTarget(request.target.targetId);
  return target !== null && sameTarget(target, request.target);
}
function scopedReceipt(request: PreparedRequest, deps: OmniExecutionDependencies): VideoReceipt {
  const receipt = deps.ledger.video(request.id);
  if (!receipt || receipt.scope_json !== canonicalJson(request.scope) || receipt.target_json !== canonicalJson(request.target)) throw new Error("没有绑定当前请求的受理回执。");
  return receipt;
}
function credential(request: PreparedRequest, deps: OmniExecutionDependencies): Record<string,string> {
  const secret = deps.resolveCredential(request.scope);
  if (!secret?.trim()) throw new Error("当前账户没有可用密钥。");
  return { "x-goog-api-key": secret, "Content-Type": "application/json" };
}
function result(request: PreparedRequest, kind: Extract<OmniJobResult,{message:string}>["kind"], responseId: string | null, message: string): OmniJobResult {
  return {kind,requestId:request.id,responseId,message};
}
function received(raw: unknown): Interaction {
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) throw new Error("Omni 原始 REST 回执无效或模型不符。");
  return parsed.data;
}
function fileId(uri: string): string {
  // Accept only documented provider file resource names or canonical download URIs.
  // Never follow a provider-supplied arbitrary URL with the API key.
  const resource = /^files\/([a-zA-Z0-9_-]+)$/.exec(uri);
  if (resource) return resource[1]!;
  const url = new URL(uri);
  const match = /^\/v1beta\/files\/([a-zA-Z0-9_-]+)(?::download)?$/.exec(url.pathname);
  if (url.origin !== ORIGIN || url.username || url.password || url.hash || !match) throw new Error("视频回执包含不可接受的下载地址。");
  return match[1]!;
}
async function terminal(request: PreparedRequest, deps: OmniExecutionDependencies, responseId: string, bytes: Uint8Array, body: OutputExpectation): Promise<OmniJobResult> {
  if (bytes.length > MAX_VIDEO_BYTES || !isMp4(bytes)) throw new Error("返回文件不是可识别的 MP4 候选。");
  const receipt = scopedReceipt(request,deps);
  if (receipt.stopped) return result(request,"cancelled-local",responseId,"本地已停止；远端可能继续处理及计费。");
  const record = deps.ledger.find(request.id);
  if (!record || record.state !== "submitting") return result(request,"closed",responseId,"请求已有终态，不再次提交或采用。");
  const candidate: VideoCandidate = { mimeType:"video/mp4",bytes,digest:digest(bytes),expectedDurationSeconds:Number(body.response_format.duration.slice(0,-1)),expectedResolution:body.response_format.resolution };
  // Keep the receipt recoverable by authenticated GET until the actual file has
  // reached the durable project inbox. If persistence fails or process exits,
  // never re-submit the costly generation. This callback is idempotent by request ID.
  const persisted = await deps.persistCandidate?.({requestId:request.id,responseId,candidate});
  if (deps.ledger.find(request.id)?.state !== "submitting") return result(request,"closed",responseId,"请求已有终态，不重复写回。");
  const stale = persisted === "stale" || !currentTarget(request,deps) || !sameScope(deps.currentCapability("video")?.scope ?? {} as ProviderScope,request.scope);
  deps.ledger.finish(request.id, stale ? "stale" : "candidate", responseId);
  return {kind:stale?"stale":"candidate",requestId:request.id,responseId,candidate};
}
async function processInteraction(request: PreparedRequest, deps: OmniExecutionDependencies, interaction: Interaction, body: OutputExpectation): Promise<OmniJobResult> {
  deps.ledger.recordVideo(request.id,interaction.id,interaction.status);
  if (scopedReceipt(request,deps).stopped) return result(request,"cancelled-local",interaction.id,"本地已停止；远端可能继续处理及计费。");
  const prior = deps.ledger.find(request.id);
  if (!prior || prior.state !== "submitting") return result(request,"closed",interaction.id,"请求已有终态。");
  if (interaction.status === "in_progress") return result(request,"pending",interaction.id,"已记录受理 ID；仅可按原账户查询。");
  if (interaction.status !== "completed") {
    deps.ledger.finish(request.id,"uncertain",interaction.id);
    return result(request,interaction.status==="cancelled"?"cancelled":"failed",interaction.id,`服务商状态：${interaction.status}，未重新派发或释放费用。`);
  }
  const outputs = interaction.steps.filter(s=>s.type==="model_output").flatMap(s=>s.content??[]).filter(c=>c.type==="video");
  if (outputs.length !== 1 || outputs[0]!.mime_type !== "video/mp4") throw new Error("Omni 回执没有唯一的正式 MP4 输出。");
  const video = outputs[0]!;
  if (video.uri) {
    deps.ledger.recordVideo(request.id,interaction.id,"completed",fileId(video.uri));
    return result(request,"pending",interaction.id,"已受理视频；等待文件 ACTIVE 后下载。");
  }
  if (video.data) {
    if (video.data.length > Math.ceil(MAX_VIDEO_BYTES/3)*4) throw new Error("视频内联回片过大。");
    const bytes = Buffer.from(video.data,"base64");
    if (bytes.toString("base64") !== video.data) throw new Error("视频回片编码无效。");
    return terminal(request,deps,interaction.id,bytes,body);
  }
  throw new Error("视频输出未提供可用文件或实际字节。");
}
async function bodyJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const raw: unknown = await response.json();
  if (signal.aborted) throw new Error("请求已取消或超时。");
  return raw;
}

/** Exactly one paid submission, after durable shared reserve. No polling or
 * retries are hidden in this method; resume is an explicit read-only step. */
export async function submitOmniVideo(request: PreparedRequest, deps: OmniExecutionDependencies): Promise<OmniJobResult> {
  request = Object.freeze({...request,scope:Object.freeze({...request.scope}),target:Object.freeze({...request.target})});
  const body = parsePrepared(request);
  const cap = currentScope(request,deps,true);
  const mode = body.generation_config.video_config.task === "text_to_video" ? "text" :
    body.generation_config.video_config.task === "reference_to_video" ? "references" :
      body.input.filter(c=>c.type==="image").length === 2 ? "first-last" : "first-frame";
  if (!cap.omni?.modes.includes(mode) || !cap.omni.resolutions.includes(body.response_format.resolution)) throw new Error("批准的视频模式或分辨率已失效。");
  if (!currentTarget(request,deps)) throw new Error("当前剧本或参考素材源修订已变化。");
  if (deps.signal?.aborted) throw new Error("请求已取消，未派发。");
  if (!Number.isSafeInteger(deps.timeoutMs) || deps.timeoutMs <= 0 || deps.timeoutMs > 2_147_483_647) throw new Error("请求超时设置无效。");
  const now = deps.now ?? Date.now;
  const proof = deps.verifyCreditOnly?.(request) ?? null;
  const reason = fundingReason(request,deps.approval,proof,now());
  if (reason || !proof) throw new Error(reason ?? "无可信赠金证明。");
  const headers = credential(request,deps);
  currentScope(request,deps,true);
  if (!currentTarget(request,deps)) throw new Error("当前剧本或参考素材源修订已变化。");
  const finalReason = fundingReason(request,deps.approval,proof,now());
  if (finalReason) throw new Error(finalReason);
  if (deps.signal?.aborted) throw new Error("请求已取消，未派发。");
  deps.ledger.reserve(request,proof);
  try {
    return await bounded(deps,async signal=>{
      const response = await transportOnce(deps,signal,`${ORIGIN}/v1beta/interactions`,headers,"POST",request.body);
      return processInteraction(request,deps,received(await bodyJson(response,signal)),body);
    });
  } catch {
    const receipt = scopedReceipt(request,deps);
    if (!receipt.interaction_id && deps.ledger.find(request.id)?.state === "submitting") deps.ledger.finish(request.id,"uncertain",null);
    return result(request,"unknown",receipt.interaction_id,"生成请求或回执异常，受理及费用尚未核实；不重试。");
  }
}

/** One authenticated GET step (interaction or file status/download). Same
 * request identity and original credential; no second generation request. */
export async function resumeOmniVideo(value: PreparedRequest | string, deps: OmniExecutionDependencies): Promise<OmniJobResult> {
  const {request,body}=recoverRequest(value,deps);
  currentScope(request,deps,false);
  const receipt = scopedReceipt(request,deps);
  if (receipt.stopped) return result(request,"cancelled-local",receipt.interaction_id,"本地已停止查询；不能证明远端取消或退款。");
  if (!receipt.interaction_id) return result(request,"unknown",null,"无厂商受理 ID，禁止重新生成。");
  if (deps.ledger.find(request.id)?.state !== "submitting") return result(request,"closed",receipt.interaction_id,"请求已有终态，禁止再次派发。");
  const headers = credential(request,deps);
  try {
    return await bounded(deps,async signal=>{
      if (!receipt.file_id) {
        const response = await transportOnce(deps,signal,`${ORIGIN}/v1beta/interactions/${receipt.interaction_id}`,headers,"GET");
        const interaction = received(await bodyJson(response,signal));
        if (interaction.id !== receipt.interaction_id) throw new Error("受理 ID 不匹配。");
        return processInteraction(request,deps,interaction,body);
      }
      const id = receipt.file_id;
      if (!ID.test(id)) throw new Error("文件回执 ID 无效。");
      const response = await transportOnce(deps,signal,`${ORIGIN}/v1beta/files/${id}`,headers,"GET");
      const parsed = z.object({name:z.literal(`files/${id}`),state:z.enum(["ACTIVE","PROCESSING","FAILED"])}).safeParse(await bodyJson(response,signal));
      if (!parsed.success) throw new Error("文件状态响应不符。");
      if (scopedReceipt(request,deps).stopped) return result(request,"cancelled-local",receipt.interaction_id,"已停止本地查询。");
      if (parsed.data.state === "PROCESSING") return result(request,"pending",receipt.interaction_id,"供应商文件仍在处理中。");
      if (parsed.data.state === "FAILED") {
        if (deps.ledger.find(request.id)?.state==="submitting") deps.ledger.finish(request.id,"uncertain",receipt.interaction_id);
        return result(request,"failed",receipt.interaction_id,"供应商文件处理失败；费用仍待核销。");
      }
      currentScope(request,deps,false);
      const download = await transportOnce(deps,signal,`${ORIGIN}/v1beta/files/${id}:download?alt=media`,headers,"GET");
      const length = Number(download.headers.get("content-length"));
      if (Number.isFinite(length)&&length>MAX_VIDEO_BYTES) throw new Error("视频回片超出本地大小上限。");
      // Bound actual bytes even when Content-Length is absent.
      const reader=download.body?.getReader();
      if (!reader) throw new Error("视频回片缺少数据。");
      const chunks:Uint8Array[]=[];let total=0;
      try {
        for (;;) {
          const part=await reader.read();
          if (signal.aborted) throw new Error("下载已停止。");
          if (part.done) break;
          total+=part.value.length;
          if (total>MAX_VIDEO_BYTES) throw new Error("视频回片超出本地大小上限。");
          chunks.push(part.value);
        }
      } finally { await reader.cancel().catch(()=>undefined); reader.releaseLock(); }
      return terminal(request,deps,receipt.interaction_id!,Buffer.concat(chunks,total),body);
    });
  } catch {
    return result(request,"unknown",receipt.interaction_id,"查询或下载未完成，保留受理 ID，未重新生成或释放费用。");
  }
}

/** The documented cancel endpoint is only for still-running background interactions.
 * This Omni route intentionally creates synchronous non-background interactions
 * with URI file delivery. There is no verified remote cancellation of the completed
 * generation/file processing; stop local retrieval and retain the cost reservation. */
export function cancelOmniVideo(value: PreparedRequest | string, deps: OmniExecutionDependencies): OmniJobResult {
  const {request}=recoverRequest(value,deps);
  const receipt=scopedReceipt(request,deps);
  if (deps.ledger.find(request.id)?.state !== "submitting") return result(request,"closed",receipt.interaction_id,"请求已有终态。");
  deps.ledger.stopVideo(request.id);
  return result(request,"cancelled-local",receipt.interaction_id,"本地停止；不代表服务商取消、退款或未扣费。");
}
