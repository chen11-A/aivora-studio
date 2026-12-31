import { randomUUID } from "node:crypto";
import { readFile,stat } from "node:fs/promises";
import { basename,isAbsolute } from "node:path";
import type { ProjectRepository } from "../core";
import { currentDirectorProposal, referenceLabel } from "../film";
import { compileTimeline } from "../timeline";
import type { TimelineDocument } from "../timeline";
import type { MediaTools } from "../media";
import { ComfyLedger,inspectComfy,validateComfyWorkflow,type PreparedComfyJob,type TrustedComfyInstance } from "../comfy";
import { loopback } from "../comfy/network";
import { sha256 } from "../comfy/workflow";
import { preparedControlReview,prepareShotComfy,dispatchShotComfy,recoverShotComfy,cancelShotComfy } from "../production/comfy-shot-job";
import type { ComfyWorkerRequest,ComfyWorkerData,WorkflowTicket,ComfyReview,LocalJobView } from "./comfy-contract";

type Repo=ProjectRepository<TimelineDocument>;
type Selected={view:WorkflowTicket;raw:unknown};
type Prepared={review:ComfyReview;job:PreparedComfyJob};
const validId=/^[0-9]{1,9}$/;
export const isComfyRequest=(request:{kind:string}):request is ComfyWorkerRequest=>
 ["comfyChooseWorkflow","comfyPrepare","comfyDispatch","comfyList","comfyPoll","comfyCancel"].includes(request.kind);
export class WorkerComfy {
 private selected?:Selected;
 private prepared?:Prepared;
 constructor(private readonly ledgerPath:string){}
 reset(){this.selected=undefined;this.prepared=undefined;}
 private ledger():ComfyLedger{
  if(!isAbsolute(this.ledgerPath))throw Error("本地任务账本尚未配置。");
  return new ComfyLedger(this.ledgerPath);
 }
 private jobs(repo:Repo,ledger:ComfyLedger,shotId?:string):LocalJobView[]{
  const snapshot=repo.snapshot();
  return snapshot.production.jobs.flatMap(local=>{
   if(!local.providerReceiptId||shotId&&local.shotId!==shotId)return [];
   const saved=ledger.recallProduction(local.providerReceiptId);
   if(!saved||saved.job.target.projectId!==snapshot.project.id||saved.job.target.targetId!==local.id)return [];
   const receipt=ledger.find(local.providerReceiptId);
   return [{requestId:saved.job.id,shotId:local.shotId,origin:saved.job.instance.origin,state:receipt?.state??"unknown",nativeId:receipt?.native_id??null,projectStatus:local.status}];
  });
 }
 async execute(request:ComfyWorkerRequest,repo:Repo,tools:MediaTools):Promise<ComfyWorkerData>{
  const snapshot=repo.snapshot();
  if(request.projectId!==snapshot.project.id||request.revision!==snapshot.revision)throw Error("工程已变化，请刷新本地任务。");
  if(request.kind==="comfyChooseWorkflow"){
   this.reset();
   const info=await stat(request.path),size=info.size;
   if(!info.isFile()||size<1||size>1024*1024)throw Error("请选择不超过 1 MiB 的正式 ComfyUI API JSON 工作流。");
   const bytes=await readFile(request.path);if(bytes.length!==size)throw Error("工作流文件已改变。");
   const raw:unknown=JSON.parse(bytes.toString("utf8"));
   if(!raw||typeof raw!=="object"||Array.isArray(raw))throw Error("需要 API prompt JSON，不能使用 UI 画布 JSON。");
   const nodes=Object.entries(raw as Record<string,{class_type?:string;inputs?:Record<string,unknown>}>);
   if(!nodes.length||nodes.length>128||nodes.some(([id,n])=>!validId.test(id)||!n||typeof n.class_type!=="string"||!n.inputs))throw Error("工作流节点格式无效。");
   const refs=nodes.filter(([,n])=>n.class_type==="LoadImage"),controls=nodes.filter(([,n])=>n.class_type==="LoadVideo"),outputs=nodes.filter(([,n])=>n.class_type==="SaveVideo");
   if(outputs.length!==1||controls.length>1||refs.some(([,n])=>n.inputs?.image!=="__AIVORA_INPUT__")||controls.some(([,n])=>n.inputs?.file!=="__AIVORA_INPUT__"))throw Error("需唯一 SaveVideo、至多一个 LoadVideo，所有媒体加载节点必须使用 __AIVORA_INPUT__ 占位。");
   const view:WorkflowTicket={projectId:snapshot.project.id,revision:snapshot.revision,ticket:randomUUID(),name:basename(request.path),sha256:sha256(bytes),
    referenceNodes:refs.map(([id])=>id),...(controls.length?{controlNode:controls[0]![0]}:{}),outputNode:outputs[0]![0]};
   this.selected={view,raw};return {kind:"comfyWorkflow",workflow:view};
  }
  if(request.kind==="comfyPrepare"){
   const selection=this.selected;this.prepared=undefined;
   if(!selection||selection.view.ticket!==request.ticket||selection.view.projectId!==snapshot.project.id||selection.view.revision!==snapshot.revision)throw Error("已选择工作流或工程版本失效，请重新选择。");
   if(request.referenceSlots.length!==selection.view.referenceNodes.length||
      new Set(request.referenceSlots.map(s=>s.nodeId)).size!==selection.view.referenceNodes.length||
      request.referenceSlots.some(s=>!selection.view.referenceNodes.includes(s.nodeId)))throw Error("必须逐个明确映射工作流实际参考图槽位。");
   const instance:TrustedComfyInstance={origin:request.origin,instanceId:randomUUID(),revision:randomUUID()};loopback(instance);
   const plan=currentDirectorProposal(snapshot.film),shot=plan?.shots.find(s=>s.id===request.shotId);
   if(!shot)throw Error("请选择已采用当前导演方案中的镜头。");
   let guide:Parameters<typeof prepareShotComfy>[2]["guide"];
   if(selection.view.controlNode){
    const render=compileTimeline(snapshot.timeline),spans=render.videoSpans.filter(s=>s.shotId===shot.id);
    if(!spans.length)throw Error("动态控制需要当前镜头已关联时间线和舞台。");
    const startFrame=spans[0]!.outputStartFrame,endFrame=spans.at(-1)!.outputStartFrame+spans.at(-1)!.outputFrames;
    if(spans.some((s,i)=>i>0&&s.outputStartFrame!==spans[i-1]!.outputStartFrame+spans[i-1]!.outputFrames))throw Error("只支持当前完整连续镜头作为动态控制。");
    const width=Math.min(render.width,320),height=width*render.height/render.width;
    guide={nodeId:selection.view.controlNode,range:{startFrame,endFrame},width:Number.isInteger(height)&&height%2===0&&width%2===0?width:render.width,
     height:Number.isInteger(height)&&height%2===0&&width%2===0?height:render.height};
   }
   // Only explicitly selected native JSON and approved numeric loopback metadata are inspected.
   const job=await prepareShotComfy(repo,instance,{shotId:shot.id,referenceSlots:request.referenceSlots,workflow:selection.raw,outputNodeId:selection.view.outputNode,...(guide?{guide}:{})},tools);
   const checked=await inspectComfy(instance,{currentInstance:()=>instance,timeoutMs:8000});
   validateComfyWorkflow(job,checked.objectInfo);
   const after=repo.snapshot();
   const review:ComfyReview={projectId:after.project.id,revision:after.revision,requestId:job.id,origin:instance.origin,shotId:shot.id,shotTitle:shot.title,
    durationTick:shot.durationTick,workflowName:selection.view.name,workflowJson:job.workflowJson,workflowSha256:sha256(job.workflowJson),status:"metadata-only",
    guide:preparedControlReview(job),
    bindings:job.bindings.map(b=>{
      const candidateId=request.referenceSlots.find(s=>s.nodeId===b.nodeId)?.candidateId;
      const candidate=after.film.candidates.find(c=>c.id===candidateId&&c.assetId===b.assetId);
      if(b.role==="reference-image"&&!candidate)throw Error("已审查参考图槽位与候选不符。");
      return {nodeId:b.nodeId,role:b.role,assetId:b.assetId,sha256:b.sha256,name:candidate?referenceLabel(after.film,after.assets,candidate):after.assets.find(a=>a.id===b.assetId)?.name??(b.role==="control-video"?"control.mp4":b.assetId)};
    })};
   this.prepared={review,job};this.selected=undefined;return {kind:"comfyPrepared",review};
  }
  const ledger=this.ledger();
  try{
   if(request.kind==="comfyList")return {kind:"comfyJobs",jobs:this.jobs(repo,ledger,request.shotId)};
   if(request.kind==="comfyDispatch"){
    const entry=this.prepared;
    if(!entry||entry.job.id!==request.requestId||entry.review.revision!==snapshot.revision||entry.review.projectId!==snapshot.project.id)throw Error("当前请求未完成审查或已经变化。");
    this.prepared=undefined;
    const result=await dispatchShotComfy(repo,entry.job,{ledger,currentInstance:()=>entry.job.instance,approvedJobId:entry.job.id,mediaTools:tools,timeoutMs:20000});
    return {kind:"comfyJobs",jobs:this.jobs(repo,ledger,entry.review.shotId),message:"本地任务："+result.kind};
   }
   const saved=ledger.recallProduction(request.requestId);
   if(!saved||saved.job.target.projectId!==snapshot.project.id||saved.job.instance.origin!==request.origin||
     !snapshot.production.jobs.some(j=>j.id===saved.job.target.targetId&&j.providerReceiptId===request.requestId))throw Error("该请求不属于当前工程或批准的本地实例。");
   loopback(saved.job.instance);
   const dependencies={ledger,currentInstance:()=>saved.job.instance,approvedJobId:null,mediaTools:tools,timeoutMs:20000};
   const result=request.kind==="comfyPoll"?await recoverShotComfy(repo,request.requestId,dependencies):await cancelShotComfy(repo,request.requestId,dependencies);
   return {kind:"comfyJobs",jobs:this.jobs(repo,ledger),message:"本地任务："+result.kind+("message" in result?" · "+result.message:"")};
  }finally{ledger.close();}
 }
}
