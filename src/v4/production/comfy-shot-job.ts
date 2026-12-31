import {assertPlannedStageRangeCurrent} from "../stage/planning";
import { randomUUID } from "node:crypto";
import { readFileSync,statSync } from "node:fs";
import { readFile,stat,mkdtemp,writeFile,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectRepository,ProjectSnapshot,ProjectCommand,ProjectAsset } from "../core";
import { canonicalJson,detached } from "../core/json";
import { currentAssetCandidates,currentDirectorProposal } from "../film";
import { compileTimeline,frameToTick,ticksPerFrame,type TimelineDocument } from "../timeline";
import { exportStageGuide,stageGuideBasis,type StageGuideRange,type StageGuideOptions } from "../stage-export";
import { importMedia,type MediaTools } from "../media";
import { prepareComfyJob,submitComfyJob,pollComfyJob,cancelComfyJob,type PreparedComfyJob,type ComfyBinding,type ComfyJobDependencies,
 type ComfyJobResult,type TrustedComfyInstance } from "../comfy";
import { sha256,validateControlVideoTiming,vaceTailHoldFrames } from "../comfy/workflow";
import { loopback } from "../comfy/network";
import { inspectComfyCancellation,inspectComfyRecovery } from "../comfy/jobs";
import type { ShotJobRequest,ShotTake } from "./types";

type Repo=ProjectRepository<TimelineDocument>;type Snapshot=ProjectSnapshot<TimelineDocument>;
type Guide={assetId:string;sha256:string;basisSha256:string;range:StageGuideRange;options:StageGuideOptions;asset?:ProjectAsset};
type Basis={job:ShotJobRequest;durationTick:number;referenceSlots:{candidateId:string;nodeId:string}[];guide?:Guide};
export type ShotComfyInput={shotId:string;referenceSlots:readonly {candidateId:string;nodeId:string}[];workflow:unknown;outputNodeId:string;
 guide?:{nodeId:string;range:StageGuideRange;width:number;height:number}};
export type ShotComfyDependencies=Omit<ComfyJobDependencies,"currentTarget"|"currentBasis"|"resolveAsset"|"persistCandidate">;
const prepared=new WeakMap<PreparedComfyJob,Basis>();
/** Review the same verified control basis that dispatch/recovery use, not a second UI-side plan. */
export function preparedControlReview(job:PreparedComfyJob){
 const guide=prepared.get(job)?.guide;
 if(!guide)return undefined;
 const {startFrame,endFrame}=guide.range,{width,height,tailHoldFrames=0}=guide.options;
 return {startFrame,endFrame,width,height,tailHoldFrames,generationFrames:endFrame-startFrame+tailHoldFrames};
}
function edit(repo:Repo,command:ProjectCommand<TimelineDocument>){return repo.execute({expectedRevision:repo.snapshot().revision,operationId:randomUUID(),command});}
function target(snapshot:Snapshot,basis:Basis){
 const plan=currentDirectorProposal(snapshot.film);
 const shot=plan?.shots.find(s=>s.id===basis.job.shotId);
 if(!plan||!shot||plan.id!==basis.job.proposalId||plan.outlineId!==basis.job.outlineId||plan.scriptRevision!==basis.job.scriptRevision||
   shot.durationTick!==basis.durationTick||snapshot.production.takeSelections.some(s=>s.shotId===shot.id&&s.locked))return null;
 const refs=basis.referenceSlots.map(slot=>{
  const c=currentAssetCandidates(snapshot.film).find(x=>x.id===slot.candidateId&&shot.referenceEntityIds.includes(x.entityId));
  const asset=snapshot.assets.find(a=>a.id===c?.assetId&&a.kind==="image");
  return c&&asset?{slot,candidate:c,assetId:asset.id,sha256:asset.sha256}:null;
 });
 if(refs.some(r=>!r))return null;
 if(basis.guide){
  const guide=basis.guide,asset=snapshot.assets.find(a=>a.id===guide.assetId&&a.kind==="video")??guide.asset,render=compileTimeline(snapshot.timeline);
  assertPlannedStageRangeCurrent(snapshot,render,guide.range);
  if(!asset||asset.kind!=="video"||asset.sha256!==guide.sha256||
    stageGuideBasis(snapshot.stage,render,guide.range,guide.options)!==guide.basisSha256)return null;
 }
 return {projectId:snapshot.project.id,targetId:basis.job.id,revision:sha256(canonicalJson({basis:{...basis,guide:basis.guide?{...basis.guide,asset:undefined}:undefined},shot,refs}))};
}
function current(repo:Repo,basis:Basis,id:string){
 try{const t=target(repo.snapshot(),basis);return t?.targetId===id?t:null;}catch{return null;}
}
function sameTarget(repo:Repo,basis:Basis,job:PreparedComfyJob):boolean{
 return canonicalJson(current(repo,basis,job.target.targetId))===canonicalJson(job.target);
}
function resolveBindingPath(repo:Repo,basis:Basis,assetId:string):string{
 const snapshot=repo.snapshot();
 if(snapshot.assets.some(a=>a.id===assetId))return repo.resolveAssetPath(assetId);
 if(basis.guide?.asset?.id===assetId)return join(repo.projectDir,basis.guide.asset.relativePath);
 throw Error("素材尚未登记到工程。");
}
function verifiedBindings(repo:Repo,basis:Basis,job:PreparedComfyJob):boolean{
 try{
  let total=0;
  for(const binding of job.bindings){
   const path=resolveBindingPath(repo,basis,binding.assetId),info=statSync(path);
   total+=info.size;if(total>64*1024*1024||info.size<1)return false;
   const bytes=readFileSync(path);if(bytes.length!==info.size||sha256(bytes)!==binding.sha256)return false;
  }
  return true;
 }catch{return false;}
}
/** User-selected reference IDs + actual backend rendered stage guide (optional), not arbitrary paths.
 * Local preparation stages control MP4 bytes in CAS without mutating project SQLite or Undo history. */
export async function prepareShotComfy(repo:Repo,instance:TrustedComfyInstance,input:ShotComfyInput,tools:MediaTools,signal?:AbortSignal):Promise<PreparedComfyJob>{
 loopback(instance);
 const snapshot=repo.snapshot(),plan=currentDirectorProposal(snapshot.film),shot=plan?.shots.find(s=>s.id===input.shotId);
 if(!plan||!shot)throw Error("请确认当前导演镜头。");
 if(new Set(input.referenceSlots.map(s=>s.candidateId)).size!==input.referenceSlots.length)throw Error("参考候选重复。");
 const job:ShotJobRequest={id:randomUUID(),shotId:shot.id,scriptRevision:plan.scriptRevision,outlineId:plan.outlineId,proposalId:plan.id,referenceCandidateIds:input.referenceSlots.map(s=>s.candidateId)};
 const basis:Basis={job,durationTick:shot.durationTick,referenceSlots:input.referenceSlots.map(s=>({...s}))};
 const original=target(snapshot,basis);if(!original)throw Error("镜头参考或锁定状态已变化。");
 const bindings:ComfyBinding[]=[];
 for(const slot of basis.referenceSlots){
  const c=snapshot.film.candidates.find(v=>v.id===slot.candidateId)!,a=snapshot.assets.find(x=>x.id===c.assetId)!;
  const path=repo.resolveAssetPath(a.id);if((await stat(path)).size>64*1024*1024)throw Error("参考图超过本地上限。");
  const bytes=await readFile(path,{signal});
  const png=bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if(sha256(bytes)!==a.sha256||(!png&&!(bytes[0]===255&&bytes[1]===216&&bytes.at(-2)===255&&bytes.at(-1)===217)))throw Error("已采用参考图摘要或格式无效。");
  bindings.push({assetId:a.id,sha256:a.sha256,mimeType:png?"image/png":"image/jpeg",nodeId:slot.nodeId,role:"reference-image"});
 }
 if(input.guide){
  const {width,height,nodeId}=input.guide;
  const range={startFrame:input.guide.range.startFrame,endFrame:input.guide.range.endFrame};
  const renderPlan=compileTimeline(snapshot.timeline);
  assertPlannedStageRangeCurrent(snapshot,renderPlan,range);
  if(frameToTick(range.endFrame-range.startFrame,renderPlan.frameRate)!==shot.durationTick)throw Error("控制指导片范围必须恰好匹配当前镜头计划时长。");
  const editFrames=range.endFrame-range.startFrame,tailHoldFrames=vaceTailHoldFrames(editFrames),generationFrames=editFrames+tailHoldFrames;
  try{validateControlVideoTiming(input.workflow,input.outputNodeId,nodeId,{frameCount:generationFrames,frameRate:renderPlan.frameRate,width,height});}
  catch(error){throw new Error(`已批准编辑区间 ${editFrames} 帧不变；本机 VACE 需 ${generationFrames} 帧（生成专用尾部保持 ${tailHoldFrames} 帧）。${error instanceof Error?error.message:String(error)} 原剪辑不能通过改范围解决。`);}
  const placements=renderPlan.videoSpans.filter(s=>s.shotId===shot.id);
  if(placements.length!==1||placements[0]!.outputStartFrame!==range.startFrame||placements[0]!.outputFrames!==editFrames)
   throw Error("动态控制回片只支持一个完整镜头片段；不自动重组已有切点。");
  if(placements[0]!.transitionIn)throw Error("当前镜头的入点叠化需要前置素材；本工作流只生成尾部保持帧，不改变原叠化。");
  const ids=new Set(placements.map(s=>s.assetId));
  if((await repo.verifyAssets()).some(issue=>ids.has(issue.assetId)))throw Error("舞台指导关联素材已改变。");
  const options:StageGuideOptions={width,height,revision:original.revision,basisVersion:2,...(tailHoldFrames?{tailHoldFrames}:{})};
  const temp=await mkdtemp(join(tmpdir(),"aivora-comfy-guide-"));
  try{
   const output=join(temp,"guide");
   const guide=await exportStageGuide(snapshot.stage,renderPlan,range,output,tools,options,signal);
   if(guide.frames.some(f=>f.shotId!==shot.id)||guide.durationTick!==frameToTick(generationFrames,renderPlan.frameRate))throw Error("指导片包含其他镜头或时间范围。");
   validateControlVideoTiming(input.workflow,input.outputNodeId,nodeId,guide);
   const imported=await importMedia(join(output,"control.mp4"),repo.projectDir,tools,signal);
   if(imported.sha256!==guide.files.control.sha256||imported.kind!=="video"||imported.durationTick!==guide.durationTick)throw Error("实际指导片摘要/时间不符。");
   const currentSnapshot=repo.snapshot(),currentRender=compileTimeline(currentSnapshot.timeline);
   assertPlannedStageRangeCurrent(currentSnapshot,currentRender,range);
   if(canonicalJson(target(currentSnapshot,basis))!==canonicalJson(original)||
     stageGuideBasis(currentSnapshot.stage,currentRender,range,options)!==guide.basisSha256)throw Error("准备期间舞台或镜头依据已变化。");
   const {id,kind,name,relativePath,sha256:hash,byteLength,durationTick}=imported;
   const controlAsset:ProjectAsset={id,kind,name,relativePath,sha256:hash,byteLength,durationTick};
   basis.guide={assetId:id,sha256:hash,basisSha256:guide.basisSha256,range:{...range},options,asset:controlAsset};
   bindings.push({assetId:id,sha256:hash,mimeType:"video/mp4",nodeId,role:"control-video"});
  }finally{await rm(temp,{recursive:true,force:true});}
 }
 const finalSnapshot=repo.snapshot();
 if(canonicalJson(target(finalSnapshot,{...basis,guide:undefined}))!==canonicalJson(original))throw Error("准备期间参考依据已变化。");
 const currentTarget=target(finalSnapshot,basis);
 if(!currentTarget)throw Error("准备期间镜头依据已变化。");
 const result=prepareComfyJob(instance,currentTarget,job.id,input.workflow,bindings,input.outputNodeId);
 if(result.outputKind!=="video")throw Error("该镜头必须使用正式 SaveVideo 输出。");
 prepared.set(result,detached(basis));
 return result;
}
function record(repo:Repo,job:PreparedComfyJob,basis:Basis,result:ComfyJobResult):void{
 const local=repo.snapshot().production.jobs.find(j=>j.id===basis.job.id);
 if(!local||["succeeded","failed","cancelled"].includes(local.status)||!(["failed","cancelled","unknown"] as string[]).includes(result.kind))return;
 if(!("message" in result))return;
 edit(repo,{type:"finishShotJob",jobId:basis.job.id,outcome:result.kind==="failed"?"failed":result.kind==="cancelled"?"cancelled":"unknown",providerReceiptId:job.id,error:result.message});
}
async function persist(repo:Repo,job:PreparedComfyJob,basis:Basis,result:Extract<ComfyJobResult,{candidate:unknown}>,deps:ShotComfyDependencies):Promise<"stale"|void>{
 const existing=repo.snapshot().production.jobs.find(j=>j.id===basis.job.id);
 if(existing?.providerReceiptId!==job.id)throw Error("本地镜头任务与 Worker 受理身份不符。");
 if(existing.status==="succeeded"){
  const take=repo.snapshot().production.takes.find(t=>t.id===existing.takeId);
  const asset=repo.snapshot().assets.find(a=>a.id===take?.assetId);
  if(asset?.sha256!==result.candidate.sha256||(await repo.verifyAssets()).some(issue=>issue.assetId===asset.id))throw Error("已保存回片与恢复字节不符。");
  return take?.staleReason?"stale":undefined;
 }
 const candidate=result.candidate;
 const video=candidate.probe.video;
 if(candidate.mimeType!=="video/mp4"||!video||sha256(candidate.bytes)!==candidate.sha256)throw Error("Worker 实际回片类型或摘要不符。");
 if(basis.guide){
  const editFrames=basis.guide.range.endFrame-basis.guide.range.startFrame,hold=basis.guide.options.tailHoldFrames??0;
  if(video.frameCount!==editFrames+hold||frameToTick(editFrames,video.frameRate)!==basis.durationTick||
    candidate.probe.durationTick!==frameToTick(editFrames+hold,video.frameRate)||video.startTick!==0)
   throw Error("Worker 实际回片的生成帧数、帧率或起点不符。");
 }else if(Math.abs(candidate.probe.durationTick-basis.durationTick)>ticksPerFrame(video.frameRate))throw Error("Worker 实际回片时长不符。");
 const temp=await mkdtemp(join(tmpdir(),"aivora-comfy-output-"));
 try{
  const path=join(temp,"worker-return.mp4");await writeFile(path,candidate.bytes,{flag:"wx",signal:deps.signal});
  const imported=await importMedia(path,repo.projectDir,deps.mediaTools,deps.signal);
  if(imported.kind!=="video"||imported.sha256!==candidate.sha256||imported.durationTick!==candidate.probe.durationTick)throw Error("Worker 回片导入期间改变。");
  const {id,kind,name,relativePath,sha256:hash,byteLength,durationTick}=imported;
  const asset:ProjectAsset={id,kind,name,relativePath,sha256:hash,byteLength,durationTick};
  const snapshot=repo.snapshot();
  let same=false;try{same=canonicalJson(target(snapshot,basis))===canonicalJson(job.target)&&verifiedBindings(repo,basis,job);}catch{/* old basis */}
  const stale=result.kind==="stale"||!same||deps.ledger.find(job.id)?.state==="cancel-requested";
  const take:ShotTake={...basis.job,id:basis.job.id+":returned",assetId:id,sourceInTick:0,sourceOutTick:basis.guide?basis.durationTick:durationTick,
   ...(stale?{staleReason:"Worker 返回时镜头、参考、舞台或取消状态已变化。"}:{}),
   ...(basis.guide?{stageGuide:{basisSha256:basis.guide.basisSha256,range:basis.guide.range,options:basis.guide.options}}:{})};
  repo.execute({expectedRevision:snapshot.revision,operationId:randomUUID(),command:{type:"finishShotJob",jobId:basis.job.id,outcome:"succeeded",providerReceiptId:job.id,take,asset}});
  return stale?"stale":undefined;
 }finally{await rm(temp,{recursive:true,force:true});}
}
function dependencies(repo:Repo,job:PreparedComfyJob,basis:Basis,deps:ShotComfyDependencies):ComfyJobDependencies{
 return {...deps,currentTarget:id=>current(repo,basis,id),currentBasis:()=>sameTarget(repo,basis,job)&&verifiedBindings(repo,basis,job),resolveAsset:id=>resolveBindingPath(repo,basis,id),
  persistCandidate:result=>persist(repo,job,basis,result,deps)};
}
export async function dispatchShotComfy(repo:Repo,job:PreparedComfyJob,deps:ShotComfyDependencies):Promise<ComfyJobResult>{
 const basis=prepared.get(job);
 if(!basis||!sameTarget(repo,basis,job)||deps.approvedJobId!==job.id)throw Error("缺少当前镜头 Worker 请求及明确批准。");
 if(deps.ledger.find(job.id)||repo.snapshot().production.jobs.some(j=>j.id===basis.job.id))throw Error("Worker 请求已登记，不重复提交。");
 deps.ledger.rememberProduction(job,basis);
 edit(repo,{type:"queueShotJobs",jobs:[basis.job],...(basis.guide?.asset?{controlAssets:[basis.guide.asset]}:{})});edit(repo,{type:"markShotJobRunning",jobId:basis.job.id,providerReceiptId:job.id});
 try{
  const result=await submitComfyJob(job,dependencies(repo,job,basis,deps));record(repo,job,basis,result);return result;
 }catch(error){
  edit(repo,{type:"finishShotJob",jobId:basis.job.id,outcome:deps.ledger.find(job.id)?"unknown":"failed",providerReceiptId:job.id,error:"本地 Worker 执行未确认，禁止自动重提。"});throw error;
 }
}
function recover(repo:Repo,requestId:string,deps:Pick<ShotComfyDependencies,"ledger">):{job:PreparedComfyJob;basis:Basis}{
 const stored=deps.ledger.recallProduction(requestId);
 if(!stored||!stored.context||typeof stored.context!=="object")throw Error("缺少已批准 Worker 请求依据。");
 const basis=stored.context as Basis;
 const project=repo.snapshot();
 const local=project.production.jobs.find(j=>j.id===basis.job?.id&&j.providerReceiptId===requestId);
 if(!local||stored.job.target.projectId!==project.project.id||stored.job.target.targetId!==basis.job.id||stored.job.attemptId!==basis.job.id||
   canonicalJson(local.referenceCandidateIds)!==canonicalJson(basis.job.referenceCandidateIds)||
   local.shotId!==basis.job.shotId||local.proposalId!==basis.job.proposalId||local.outlineId!==basis.job.outlineId||local.scriptRevision!==basis.job.scriptRevision)throw Error("Worker 请求与工程镜头记录不符。");
 return {job:stored.job,basis};
}
export async function recoverShotComfy(repo:Repo,requestId:string,deps:ShotComfyDependencies):Promise<ComfyJobResult>{
 const {job,basis}=recover(repo,requestId,deps);
 if(!deps.ledger.find(requestId)){
  const local=repo.snapshot().production.jobs.find(j=>j.id===basis.job.id);
  if(local&&["succeeded","failed","cancelled"].includes(local.status))return {kind:"closed",jobId:job.id,nativeId:null,message:"本地镜头任务已有终态。"};
  const result={kind:"unknown" as const,jobId:job.id,nativeId:null,message:"没有已受理 Worker 回执；不自动重新提交。"};record(repo,job,basis,result);return result;
 }
 const result=await pollComfyJob(job,dependencies(repo,job,basis,deps));record(repo,job,basis,result);return result;
}
/** An already-authorized local launcher may inspect an owned accepted receipt
 * without querying or dispatching the server. No origin or native ID from the caller. */
export function inspectShotComfyCancellation(repo:Repo,requestId:string,ledger:ShotComfyDependencies["ledger"]){
 const {job}=recover(repo,requestId,{ledger});
 const local=repo.snapshot().production.jobs.find(j=>j.id===job.target.targetId);
 if(!local||!["running","unknown"].includes(local.status))throw Error("该本地镜头任务已不允许取消。");
 const nativeId=inspectComfyCancellation(job,{ledger,currentInstance:()=>job.instance,timeoutMs:20000});
 if(!nativeId)throw Error("没有已受理的可取消本地任务。");
 return {job,nativeId};
}
/** Launcher-scoped local receipt only. Never use an unknown/planned native
 * ID to recover through MCP, or reopen a previously completed job. */
export function inspectShotComfyRecovery(repo:Repo,requestId:string,ledger:ShotComfyDependencies["ledger"]){
 const {job}=recover(repo,requestId,{ledger});
 const local=repo.snapshot().production.jobs.find(j=>j.id===job.target.targetId)!;
 const receipt=inspectComfyRecovery(job,{ledger,currentInstance:()=>job.instance,timeoutMs:20000});
 const canRecover=["running","unknown"].includes(local.status)&&["accepted","cancel-requested"].includes(receipt.state)&&receipt.nativeId!==null;
 return {job,receiptState:receipt.state,nativeId:receipt.nativeId,canRecover};
}
export async function cancelShotComfy(repo:Repo,requestId:string,deps:Pick<ShotComfyDependencies,"ledger"|"currentInstance"|"timeoutMs"|"signal">):Promise<ComfyJobResult>{
 const {job}=recover(repo,requestId,deps);return cancelComfyJob(job,deps);
}
