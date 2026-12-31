import { randomUUID } from "node:crypto";
import { mkdtemp,readFile,rm,stat,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { probeMedia,type MediaProbe,type MediaTools } from "../media";
import { canonicalJson } from "../core/json";
import { type ComfyNetworkDependencies,checkScope,localJson,localRequest,jsonBody,MAX_FILE } from "./network";
import { inspectComfy } from "./inspect";
import { ComfyLedger,type ComfyReceipt } from "./ledger";
import { sha256,parsePrepared,validateComfyWorkflow,validateControlVideoTiming,type PreparedComfyJob,type ComfyBinding,type ComfyWorkflow,type ComfyTarget } from "./workflow";

export interface ComfyJobDependencies extends ComfyNetworkDependencies{
  readonly ledger:ComfyLedger;
  readonly currentTarget:(targetId:string)=>ComfyTarget|null;
  /** Backend checks bound asset IDs/digests and target source revision. */
  readonly currentBasis:(job:PreparedComfyJob)=>boolean;
  readonly resolveAsset:(assetId:string)=>string|Promise<string>;
  readonly mediaTools:MediaTools;
  /** Explicit approval identity; not a generic always-allow UI toggle. */
  readonly approvedJobId:string|null;
  /** Idempotent local project persistence must finish before the ledger closes a candidate. */
  readonly persistCandidate?:(value:Extract<ComfyJobResult,{candidate:ComfyCandidate}>)=>Promise<"stale"|void>;
}
export interface ComfyCandidate{
  readonly mimeType:"image/png"|"video/mp4";
  readonly bytes:Uint8Array;
  readonly sha256:string;
  readonly probe:MediaProbe;
}
export type ComfyJobResult=
  |{kind:"candidate"|"stale";jobId:string;nativeId:string;candidate:ComfyCandidate}
  |{kind:"pending"|"running"|"unknown"|"failed"|"cancel-requested"|"cancelled"|"closed";jobId:string;nativeId:string|null;message:string};

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_INPUT=64*1024*1024;
const safeName=/^[A-Za-z0-9_.-]+$/;
type ReceiptScope=Pick<ComfyJobDependencies,"ledger"|"currentInstance"|"timeoutMs"|"signal">;
function scoped(job:PreparedComfyJob,deps:ReceiptScope):ComfyReceipt{
  parsePrepared(job);checkScope(job.instance,deps);
  const receipt=deps.ledger.find(job.id);
  if(!receipt||receipt.scope_json!==canonicalJson(job.instance)||receipt.target_json!==canonicalJson(job.target)||
     receipt.output_node!==job.outputNodeId||receipt.output_kind!==job.outputKind)throw new Error("没有对应本地 Worker 受理记录。");
  return receipt;
}
function isCurrent(job:PreparedComfyJob,deps:ComfyJobDependencies):boolean{
  const target=deps.currentTarget(job.target.targetId);
  return !!target&&canonicalJson(target)===canonicalJson(job.target)&&deps.currentBasis(job);
}
function requireCurrent(job:PreparedComfyJob,deps:ComfyJobDependencies):void{
  checkScope(job.instance,deps);
  if(!isCurrent(job,deps))throw new Error("当前工程源修订或素材身份已改变，禁止派发。");
}
function result(job:PreparedComfyJob,nativeId:string|null,kind:Extract<ComfyJobResult,{message:string}>["kind"],message:string):ComfyJobResult{return {kind,jobId:job.id,nativeId,message};}
function ext(mime:ComfyBinding["mimeType"]):string{return mime==="image/png"?"png":mime==="image/jpeg"?"jpg":"mp4";}
async function readBinding(job:PreparedComfyJob,binding:ComfyBinding,deps:ComfyJobDependencies,g:ComfyWorkflow):Promise<Buffer>{
  requireCurrent(job,deps);
  const path=await deps.resolveAsset(binding.assetId);
  const info=await stat(path);
  if(!info.isFile()||info.size<1||info.size>MAX_INPUT)throw new Error("本地引用素材大小无效。");
  const probe=await probeMedia(path,deps.mediaTools,deps.signal,{requireUniformVideoDimensions:binding.role==="control-video"});
  const bytes=await readFile(path,{signal:deps.signal});
  if(bytes.length!==info.size||sha256(bytes)!==binding.sha256)throw new Error("引用素材摘要已改变。");
  if(binding.mimeType==="video/mp4"){
    if(!probe.video||bytes.length<16||bytes.toString("ascii",4,8)!=="ftyp")throw new Error("控制视频不是实际 MP4。");
    validateControlVideoTiming(g,job.outputNodeId,binding.nodeId,probe.video);
  }else if(!probe.image||!(binding.mimeType==="image/png"?bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])):
    bytes[0]===255&&bytes[1]===216&&bytes[bytes.length-2]===255&&bytes[bytes.length-1]===217))throw new Error("引用素材不是实际指定类型图片。");
  requireCurrent(job,deps);
  return bytes;
}
function uploadName(job:PreparedComfyJob,binding:ComfyBinding):string {
  return `aivora-${job.id.slice(0,20)}-${binding.nodeId}-${binding.sha256.slice(0,12)}.${ext(binding.mimeType)}`;
}
function expectedGraph(job:PreparedComfyJob):ComfyWorkflow{
  const g=parsePrepared(job);
  for(const binding of job.bindings)g[binding.nodeId]!.inputs[binding.role==="control-video"?"file":"image"]=uploadName(job,binding);
  g[job.outputNodeId]!.inputs.filename_prefix=`aivora-${job.id.slice(0,24)}`;
  return g;
}
async function upload(job:PreparedComfyJob,binding:ComfyBinding,bytes:Buffer,deps:ComfyJobDependencies):Promise<string>{
  requireCurrent(job,deps);
  const name=uploadName(job,binding);
  const boundary="aivora-"+randomUUID();
  const body=Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="${name}"\r\nContent-Type: ${binding.mimeType}\r\n\r\n`),
    bytes,Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\ninput\r\n--${boundary}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\nfalse\r\n--${boundary}--\r\n`),
  ]);
  const response=await localRequest(job.instance,deps,"/upload/image","POST",body,`multipart/form-data; boundary=${boundary}`);
  let raw:unknown;try{raw=JSON.parse(response.toString("utf8"));}catch{throw new Error("上传回执无效。");}
  const receipt=z.object({name:z.literal(name),subfolder:z.literal(""),type:z.literal("input")}).safeParse(raw);
  if(!receipt.success)throw new Error("上传回执未绑定本次输入文件。");
  const query=new URLSearchParams({filename:name,type:"input",subfolder:""});
  const saved=await localRequest(job.instance,deps,"/view?"+query.toString(),"GET",undefined,undefined,MAX_INPUT);
  if(saved.length!==bytes.length||sha256(saved)!==binding.sha256)throw new Error("Worker 实际保存的参考文件摘要不符。");
  return name;
}
const promptResponse=z.object({prompt_id:z.string().regex(UUID),node_errors:z.record(z.unknown()).optional()});
function freezeRequest(job:PreparedComfyJob):PreparedComfyJob{return Object.freeze({...job,instance:Object.freeze({...job.instance}),target:Object.freeze({...job.target}),bindings:Object.freeze(job.bindings.map(b=>Object.freeze({...b})))});}
export async function submitComfyJob(job:PreparedComfyJob,deps:ComfyJobDependencies):Promise<ComfyJobResult>{
  job=freezeRequest(job);
  parsePrepared(job);requireCurrent(job,deps);
  if(deps.approvedJobId!==job.id)throw new Error("缺少当前 Worker 请求的明确授权。");
  if(deps.ledger.find(job.id))throw new Error("该 Worker 请求已有受理记录，禁止重复派发。");
  const observation=await inspectComfy(job.instance,deps);
  const g=validateComfyWorkflow(job,observation.objectInfo);
  // Metadata readiness is not proof of GPU memory, checkpoint loading, or output quality.
  const sources:{binding:ComfyBinding;bytes:Buffer}[]=[];
  let total=0;
  for(const binding of job.bindings){
    const bytes=await readBinding(job,binding,deps,g);total+=bytes.length;
    if(total>MAX_INPUT)throw new Error("本次引用素材总大小超过本地上限。");
    sources.push({binding,bytes});
  }
  requireCurrent(job,deps);
  const receipt=deps.ledger.reserve(job);
  try{
    for(const {binding,bytes} of sources){
      requireCurrent(job,deps);
      const name=await upload(job,binding,bytes,deps);
      g[binding.nodeId]!.inputs[binding.role==="control-video"?"file":"image"]=name;
    }
    g[job.outputNodeId]!.inputs.filename_prefix=`aivora-${job.id.slice(0,24)}`;
    for (const {binding,bytes} of sources) {
      const current=await readBinding(job,binding,deps,g);
      if(!current.equals(bytes)) throw Error("上传后引用已变化，未提交工作流。");
    }
    requireCurrent(job,deps);
    if(!deps.ledger.submit(job.id))throw new Error("Worker 请求不再处于可提交状态。");
    const response=promptResponse.safeParse(await localJson(job.instance,deps,"/prompt","POST",jsonBody({prompt:g,prompt_id:receipt.planned_id})));
    if(!response.success||Object.keys(response.data.node_errors??{}).length)throw new Error("Worker 返回节点错误或缺少原生任务 ID。");
    deps.ledger.accept(job.id,response.data.prompt_id);
    return result(job,response.data.prompt_id,"pending","已记录 ComfyUI 原生任务 ID。");
  }catch{
    const state=deps.ledger.find(job.id)?.state;
    if(state==="uploading")deps.ledger.change(job.id,"failed",["uploading"]);
    else if(state==="submitting")deps.ledger.change(job.id,"unknown",["submitting"]);
    return result(job,null,state==="uploading"?"failed":"unknown","Worker 上传或受理未确认；不自动重试。");
  }
}
const historySchema=z.object({prompt:z.tuple([z.number(),z.string(),z.unknown()]).rest(z.unknown()),
  status:z.object({status_str:z.string(),completed:z.boolean(),messages:z.array(z.unknown()).optional()}),
  outputs:z.record(z.unknown())});
const fileSchema=z.object({filename:z.string(),subfolder:z.string(),type:z.literal("output")});
function outputFile(job:PreparedComfyJob,record:z.infer<typeof historySchema>):z.infer<typeof fileSchema>{
  const out=z.record(z.unknown()).safeParse(record.outputs[job.outputNodeId]);
  if(!out.success)throw new Error("指定输出节点没有文件回执。");
  // PreviewVideo uses images in current official UI helper; older schemas may
  // expose videos. Only the approved output node/file type is accepted.
  const list=job.outputKind==="image"?out.data.images:(out.data.images??out.data.videos);
  const files=z.array(fileSchema).length(1).safeParse(list);
  if(!files.success)throw new Error("Worker 输出不含唯一已批准文件。");
  const f=files.data[0]!,prefix=`aivora-${job.id.slice(0,24)}_`;
  if(!safeName.test(f.filename)||!f.filename.startsWith(prefix)||f.subfolder!==""||
    !f.filename.endsWith(job.outputKind==="image"?".png":".mp4"))throw new Error("Worker 返回未绑定本任务的文件或路径。");
  return f;
}
async function verifyCandidate(job:PreparedComfyJob,bytes:Buffer,deps:ComfyJobDependencies):Promise<ComfyCandidate>{
  const dir=await mkdtemp(join(tmpdir(),"aivora-comfy-"));
  try{
    const path=join(dir,job.outputKind==="image"?"result.png":"result.mp4");
    await writeFile(path,bytes,{flag:"wx",signal:deps.signal});
    const control=job.bindings.find(b=>b.role==="control-video");
    const probe=await probeMedia(path,deps.mediaTools,deps.signal,{requireUniformVideoDimensions:!!control});
    if(job.outputKind==="image"?(!probe.image||!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))):
      (!probe.video||bytes.length<16||bytes.toString("ascii",4,8)!=="ftyp"))throw new Error("Worker 文件未通过真实解码类型检查。");
    if(control&&probe.video){
      const expected=validateControlVideoTiming(parsePrepared(job),job.outputNodeId,control.nodeId,probe.video);
      if(probe.video.width!==expected.width||probe.video.height!==expected.height)
        throw new Error("Worker 控制回片实际分辨率与批准工作流不符。");
    }
    return {mimeType:job.outputKind==="image"?"image/png":"video/mp4",bytes,sha256:sha256(bytes),probe};
  }finally{await rm(dir,{recursive:true,force:true});}
}
function queueContains(value:unknown,id:string,job:PreparedComfyJob):"pending"|"running"|"unknown"{
  const q=z.object({queue_running:z.array(z.array(z.unknown())),queue_pending:z.array(z.array(z.unknown()))}).safeParse(value);
  if(!q.success)return "unknown";
  const matches=(row:unknown[])=>row[1]===id&&canonicalJson(row[2])===canonicalJson(expectedGraph(job));
  if(q.data.queue_running.some(matches))return "running";
  if(q.data.queue_pending.some(matches))return "pending";
  return "unknown";
}
export async function pollComfyJob(job:PreparedComfyJob,deps:ComfyJobDependencies):Promise<ComfyJobResult>{
  job=freezeRequest(job);
  const receipt=scoped(job,deps);
  if(["candidate","stale","failed","cancelled"].includes(receipt.state))return result(job,receipt.native_id,"closed","本地 Worker 请求已有终态。");
  if(receipt.state==="uploading")return result(job,null,"unknown","上传阶段中断，未确认已提交。");
  const id=receipt.native_id??receipt.planned_id;
  if(!UUID.test(id))throw new Error("Worker 原生任务 ID 无效。");
  try{
    const raw=z.record(z.unknown()).parse(await localJson(job.instance,deps,`/history/${id}`));
    if(raw[id]===undefined){
      const queued=queueContains(await localJson(job.instance,deps,"/queue"),id,job);
      if(queued!=="unknown"&&!receipt.native_id)deps.ledger.accept(job.id,id);
      return result(job,receipt.native_id??(queued==="unknown"?null:id),queued,queued==="unknown"?"队列和历史均未找到该任务，禁止自动重提。":"仍在原生队列。");
    }
    const h=historySchema.parse(raw[id]);
    if(h.prompt[1]!==id)throw new Error("历史回执身份不符。");
    const submitted=h.prompt[2] as ComfyWorkflow;
    if(canonicalJson(submitted)!==canonicalJson(expectedGraph(job)))throw new Error("Worker 历史不是该请求提交的输出。");
    if(!receipt.native_id)deps.ledger.accept(job.id,id);
    if(h.status.status_str!=="success"||!h.status.completed){
      const interrupted=h.status.messages?.some(x=>Array.isArray(x)&&x[0]==="execution_interrupted");
      if(h.status.status_str==="error"||interrupted){
        deps.ledger.change(job.id,interrupted?"cancelled":"failed",["accepted","cancel-requested","unknown","submitting"]);
        return result(job,id,interrupted?"cancelled":"failed","Worker 返回执行失败或明确中断。");
      }
      return result(job,id,"unknown","Worker 历史未证明执行成功。");
    }
    const f=outputFile(job,h);
    const query=new URLSearchParams({filename:f.filename,subfolder:f.subfolder,type:"output"});
    const bytes=await localRequest(job.instance,deps,"/view?"+query.toString(),"GET",undefined,undefined,MAX_FILE);
    const candidate=await verifyCandidate(job,bytes,deps);
    checkScope(job.instance,deps);
    let stale=!isCurrent(job,deps)||deps.ledger.find(job.id)?.state==="cancel-requested";
    let candidateResult:Extract<ComfyJobResult,{candidate:ComfyCandidate}>={kind:stale?"stale":"candidate",jobId:job.id,nativeId:id,candidate};
    // If the project import fails/crashes, keep the retrievable receipt open. Recovery
    // re-downloads only this exact output and idempotently persists it, never repeats POST.
    const persisted=await deps.persistCandidate?.(candidateResult);
    if(persisted==="stale"){stale=true;candidateResult={...candidateResult,kind:"stale"};}
    if(!deps.ledger.change(job.id,stale?"stale":"candidate",["accepted","cancel-requested","unknown","submitting"]))return result(job,id,"closed","任务结果已处理。");
    return candidateResult;
  }catch{return result(job,receipt.native_id,"unknown","查询、输出验证或下载未完成；未重提任务。");}
}
function cancelableNativeId(receipt:ComfyReceipt):string|null{
  return receipt.state==="accepted"&&receipt.native_id&&UUID.test(receipt.native_id)?receipt.native_id:null;
}
/** Read-only local receipt; no server query or inference of remote state. */
export function inspectComfyRecovery(job:PreparedComfyJob,deps:ReceiptScope){
  const receipt=scoped(job,deps);
  if(receipt.native_id!==null&&!UUID.test(receipt.native_id))throw Error("Worker 已受理任务身份无效。");
  return {state:receipt.state,nativeId:receipt.native_id};
}
/** Read-only inspection shares the exact receipt and native-ID checks of cancellation. */
export function inspectComfyCancellation(job:PreparedComfyJob,deps:ReceiptScope):string|null {
  return cancelableNativeId(scoped(job,deps));
}
/** Current official targeted job cancel route only. Older servers' globally
 * scoped interrupt is never called. Wait for actual history to confirm. */
export async function cancelComfyJob(job:PreparedComfyJob,deps:ReceiptScope):Promise<ComfyJobResult>{
  job=freezeRequest(job);const receipt=scoped(job,deps);
  if(!cancelableNativeId(receipt)||!deps.ledger.change(job.id,"cancel-requested",["accepted"]))return result(job,receipt.native_id,"unknown","无已确认的可取消所属任务；未发全局停止命令。");
  try{
    const raw=z.object({cancelled:z.boolean()}).safeParse(await localJson(job.instance,deps,`/api/jobs/${receipt.native_id}/cancel`,"POST",jsonBody({})));
    return result(job,receipt.native_id,raw.success&&raw.data.cancelled?"cancel-requested":"unknown","已请求本任务定向停止，等待原生历史确认。");
  }catch{return result(job,receipt.native_id,"unknown","Worker 未确认定向取消（可能不支持），不调用全局 interrupt。");}
}
