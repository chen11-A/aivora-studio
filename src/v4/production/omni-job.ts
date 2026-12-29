import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectRepository, ProjectSnapshot, ProjectCommand } from "../core";
import { canonicalJson } from "../core/json";
import { currentAssetCandidates, currentDirectorProposal } from "../film";
import { importMedia, probeMedia, type MediaTools } from "../media";
import { ticksPerFrame, type TimelineDocument } from "../timeline";
import { fundingReason, prepareOmniVideoRequest, readOmniReference, submitOmniVideo, resumeOmniVideo, type ModelCapability,
  type PreparedRequest, type Target, type OmniExecutionDependencies, type OmniVideoInput, type VideoCandidate, type OmniJobResult } from "../providers";
import { digest } from "../providers/contracts";
import type { ShotJobRequest, ProductionJob, ShotTake } from "./types";

type Snapshot = ProjectSnapshot<TimelineDocument>;
type Repo = ProjectRepository<TimelineDocument>;
export type ShotOmniPreparation = { job: ShotJobRequest; request: PreparedRequest; };
export type ShotOmniDependencies = Omit<OmniExecutionDependencies,"currentTarget"|"persistCandidate">;

function edit(repo: Repo, command: ProjectCommand<TimelineDocument>) {
  return repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
}
function selectedBasis(snapshot: Snapshot, job: ShotJobRequest): Target | null {
  const plan = currentDirectorProposal(snapshot.film);
  if (!plan || plan.id !== job.proposalId || plan.scriptRevision !== job.scriptRevision || plan.outlineId !== job.outlineId ||
      snapshot.production.takeSelections.some(selection => selection.shotId === job.shotId && selection.locked)) return null;
  const shot = plan.shots.find(s => s.id === job.shotId);
  if (!shot) return null;
  const selected = currentAssetCandidates(snapshot.film);
  const references = job.referenceCandidateIds.map(id => {
    const candidate = selected.find(c => c.id === id && shot.referenceEntityIds.includes(c.entityId));
    const asset = snapshot.assets.find(a => a.id === candidate?.assetId && a.kind === "image");
    return candidate && asset ? { candidate, assetId: asset.id, sha256: asset.sha256 } : null;
  });
  if (references.some(r => r === null)) return null;
  return {projectId:snapshot.project.id,targetId:job.id,revision:digest(canonicalJson({shot,scriptRevision:job.scriptRevision,outlineId:job.outlineId,proposalId:job.proposalId,references}))};
}

/** Prepare actual selected reference bytes and a stable job target. No endpoint, queue, or debit here. */
export async function prepareShotOmni(repo:Repo, shotId:string, referenceCandidateIds:string[], capability:ModelCapability,
  input:Omit<OmniVideoInput,"references">, tools:MediaTools, signal?:AbortSignal, now=Date.now()):Promise<ShotOmniPreparation> {
  const snapshot=repo.snapshot(); const plan=currentDirectorProposal(snapshot.film);
  if(!plan)throw Error("请先采用当前导演计划。");
  if(new Set(referenceCandidateIds).size!==referenceCandidateIds.length)throw Error("参考候选重复。");
  const job:ShotJobRequest={id:randomUUID(),shotId,scriptRevision:plan.scriptRevision,outlineId:plan.outlineId,proposalId:plan.id,referenceCandidateIds:[...referenceCandidateIds]};
  const target=selectedBasis(snapshot,job);
  if(!target)throw Error("镜头或参考已变化或锁定。");
  const refs=[];
  for(const id of referenceCandidateIds){
    const candidate=snapshot.film.candidates.find(c=>c.id===id)!;
    const a=snapshot.assets.find(a=>a.id===candidate.assetId)!;
    const ext=a.relativePath.toLowerCase().split(".").at(-1);
    if(ext!=="png"&&ext!=="jpg"&&ext!=="jpeg")throw Error("当前只接入明确采用的 PNG/JPEG 参考。");
    refs.push(await readOmniReference(repo.resolveAssetPath(a.id),ext==="png"?"image/png":"image/jpeg",a.sha256,tools,signal));
  }
  if(canonicalJson(selectedBasis(repo.snapshot(),job))!==canonicalJson(target))throw Error("准备期间镜头依据已改变。");
  return {job,request:prepareOmniVideoRequest(capability,target,job.id,{...input,references:refs},now)};
}
function getJob(repo:Repo,id:string):ProductionJob {
  const job=repo.snapshot().production.jobs.find(j=>j.id===id);
  if(!job)throw Error("制作任务不存在。");return job;
}

async function persist(repo:Repo,jobId:string,requestId:string,candidate:VideoCandidate,tools:MediaTools,deps:ShotOmniDependencies):Promise<"stale"|void>{
  const job=getJob(repo,jobId);
  if(job.providerReceiptId!==requestId)throw Error("制作任务与供应商请求不匹配。");
  const existing=repo.snapshot().production.takes.find(t=>t.id===`${job.id}:returned`);
  if(job.status==="succeeded"){
    const asset=repo.snapshot().assets.find(a=>a.id===existing?.assetId);
    if(asset?.sha256!==candidate.digest)throw Error("已持久化候选与恢复字节不同。");
    if((await repo.verifyAssets()).some(issue=>issue.assetId===asset.id))throw Error("已保存回片素材校验失败。");return existing?.staleReason?"stale":undefined;
  }
  if(digest(candidate.bytes)!==candidate.digest)throw Error("返回文件摘要无效。");
  const temp=await mkdtemp(join(tmpdir(),"aivora-provider-return-"));
  try{
    const path=join(temp,`${job.id}.mp4`); await writeFile(path,candidate.bytes,{flag:"wx"});
    const measured=await probeMedia(path,tools);
    const video=measured.video;
    const expectedHeight=candidate.expectedResolution==="4k"?2160:Number.parseInt(candidate.expectedResolution,10);
    if(measured.kind!=="video"||!video||Math.min(video.width,video.height)!==expectedHeight||
      Math.abs(measured.durationTick-candidate.expectedDurationSeconds*240000)>ticksPerFrame(video.frameRate))throw Error("实际回片帧/时长/分辨率与已批准规格不符。");
    const asset=await importMedia(path,repo.projectDir,tools);
    if(asset.sha256!==candidate.digest)throw Error("回片在导入期间发生变化。");
    // Read the exact original receipt immediately before the synchronous project commit.
    // An Undo or later unlock must not erase the fact that the return arrived stale.
    const receipt=deps.ledger.video(requestId);
    if(!receipt)throw Error("缺少镜头回片的原始请求回执。");
    const stale=receipt.stopped!==0||canonicalJson(selectedBasis(repo.snapshot(),job))!==receipt.target_json||
      canonicalJson(deps.currentCapability("video")?.scope??null)!==receipt.scope_json;
    const take:ShotTake={id:`${job.id}:returned`,shotId:job.shotId,scriptRevision:job.scriptRevision,outlineId:job.outlineId,proposalId:job.proposalId,
      referenceCandidateIds:[...job.referenceCandidateIds],assetId:asset.id,sourceInTick:0,sourceOutTick:asset.durationTick,
      ...(stale?{staleReason:"回片登记时镜头、参考、账户或停止状态已变化。"}:{})};
    const {id,kind,name,relativePath,sha256,byteLength,durationTick}=asset;
    edit(repo,{type:"finishShotJob",jobId,outcome:"succeeded",providerReceiptId:requestId,take,asset:{id,kind,name,relativePath,sha256,byteLength,durationTick}});
    return stale?"stale":undefined;
  }finally{await rm(temp,{recursive:true,force:true});}
}
function dependencies(repo:Repo,jobId:string,tools:MediaTools,deps:ShotOmniDependencies):OmniExecutionDependencies {
  return {...deps,currentTarget:id=>id===jobId?selectedBasis(repo.snapshot(),getJob(repo,jobId)):null,
    persistCandidate:value=>persist(repo,jobId,value.requestId,value.candidate,tools,deps)};
}
function record(repo:Repo,jobId:string,result:OmniJobResult):void {
  const job=getJob(repo,jobId);
  if(job.status==="succeeded"||result.kind==="pending"||result.kind==="closed")return;
  if(!("message" in result))return; // callback already persisted, never auto-adopt
  const outcome=result.kind==="failed"?"failed":result.kind==="cancelled"?"cancelled":"unknown";
  edit(repo,{type:"finishShotJob",jobId,outcome,providerReceiptId:result.requestId,error:result.message});
}
/** Call only from a backend with independently verified grant-only proof. */
export async function dispatchShotOmni(repo:Repo,prepared:ShotOmniPreparation,tools:MediaTools,deps:ShotOmniDependencies):Promise<OmniJobResult>{
  const {job,request}=prepared;
  if(request.attemptId!==job.id||canonicalJson(selectedBasis(repo.snapshot(),job))!==canonicalJson(request.target))throw Error("已准备镜头修订已变化。");
  const proof=deps.verifyCreditOnly?.(request)??null;
  const reason=fundingReason(request,deps.approval,proof,(deps.now??Date.now)());
  if(reason||!proof)throw Error(reason??"无可信赠金证明。");
  if(repo.snapshot().production.jobs.some(j=>j.id===job.id)||deps.ledger.find(request.id))throw Error("该请求已登记，禁止重复派发。");
  edit(repo,{type:"queueShotJobs",jobs:[job]});
  edit(repo,{type:"markShotJobRunning",jobId:job.id,providerReceiptId:request.id});
  try{
    const result=await submitOmniVideo(request,dependencies(repo,job.id,tools,deps));record(repo,job.id,result);return result;
  }catch(error){
    if(getJob(repo,job.id).status!=="succeeded")edit(repo,{type:"finishShotJob",jobId:job.id,outcome:deps.ledger.find(request.id)?"unknown":"failed",providerReceiptId:request.id,error:"生成未完成，未自动重试；费用状态按真实回执核对。"});
    throw error;
  }
}
export async function recoverShotOmni(repo:Repo,jobId:string,tools:MediaTools,deps:ShotOmniDependencies):Promise<OmniJobResult>{
  const job=getJob(repo,jobId);if(!job.providerReceiptId)throw Error("没有可恢复的请求回执，不能重新生成。");
  const result=await resumeOmniVideo(job.providerReceiptId,dependencies(repo,job.id,tools,deps));record(repo,jobId,result);return result;
}
