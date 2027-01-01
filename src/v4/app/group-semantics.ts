import {mkdtemp,rm,unlink} from "node:fs/promises";
import {dirname,join} from "node:path";
import type {ProjectRepository} from "../core";
import type {TimelineDocument} from "../timeline";
import {TICKS_PER_SECOND} from "../timeline";
import type {MediaTools} from "../media";
import {checkAbort,publishNew} from "../media/process";
import type {Snapshot} from "./contracts";
import {GROUP_CUT_LIMITS as sourceLimits} from "./group-cut-contract";
import {GROUP_SEMANTIC_LIMITS as limits,type GroupSemanticRequest,type GroupSemanticResult,type ReleaseGroupSemantic} from "./group-semantic-contract";
import {captureGroupVideo} from "./group-cuts";
import {adaptSemanticEvidence,chooseSemanticSamples,prepareSemanticEvidence,writeSemanticSheet} from "./group-semantic-evidence";
import {decodeSemanticFindings,semanticOrderConflicts,semanticPrompt,semanticSchema,semanticTargets} from "./group-semantic-model";
import {runLocalSemantic,type SemanticAdapter} from "./group-semantic-adapter";

type Repo=ProjectRepository<TimelineDocument>;
type Job=GroupSemanticRequest&{outputPath:string;modelDirectory:string};
const current=(r:GroupSemanticRequest,s:Snapshot)=>r.projectId===s.project.id&&r.revision===s.revision&&!!r.episodeId&&r.episodeId===s.production.activeEpisodeId;

/** A separate read-only cancellation scope. No dispatch ledger, adoption or repository commands. */
export class GroupSemanticSession{
 private active?:{scope:GroupSemanticRequest;controller:AbortController};
 constructor(private readonly adapter:SemanticAdapter=runLocalSemantic){}
 cancel(request?:ReleaseGroupSemantic){
  if(this.active&&(!request||(request.requestId===this.active.scope.requestId&&request.projectId===this.active.scope.projectId&&request.revision===this.active.scope.revision))){
   const active=this.active;this.active=undefined;active.controller.abort();
  }
 }
 invalidate(snapshot:Snapshot){if(this.active&&!current(this.active.scope,snapshot))this.cancel();}
 async run(repo:Repo,request:Job,tools:MediaTools):Promise<GroupSemanticResult&{path:string}>{
  const snapshot=repo.snapshot();
  if(!current(request,snapshot))throw Error("工程或当前分集已变化，请刷新后重试。");
  const target=semanticTargets(snapshot,request);
  const asset=snapshot.assets.find(a=>a.id===request.assetId&&a.kind==="video");
  if(!asset?.durationTick||asset.byteLength>sourceLimits.bytes||asset.durationTick>sourceLimits.durationSeconds*TICKS_PER_SECOND)throw Error("请选择符合切点分析相同原片限制（60秒、256MiB）的已导入视频。");
  this.cancel();
  const controller=new AbortController(),job={scope:request,controller},started=performance.now();
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(limits.timeoutMs+limits.preparationMs)]);
  this.active=job;
  let staging:string|undefined,published=false;
  const assertCurrent=()=>{checkAbort(signal);if(this.active!==job||!current(request,repo.snapshot()))throw Error("剧情匹配候选已失效。");};
  try{
   staging=await mkdtemp(join(dirname(request.outputPath),".aivora-group-semantic-"));
   const {captured,native,verifyLive}=await captureGroupVideo(repo,asset,staging,tools,signal);
   const selection=chooseSemanticSamples(native,snapshot,request);
   const baseline=await prepareSemanticEvidence(captured,staging,native,snapshot,selection.indices,tools,signal);
   const {evidence,sampleSelection}=await adaptSemanticEvidence(captured,staging,native,snapshot,selection,baseline,tools,signal,limits.preparationMs-(performance.now()-started));
   assertCurrent();
   const prompt=semanticPrompt(target.targets,evidence.samples),schema=semanticSchema(target.targets,evidence.samples.length);
   const response=await this.adapter({requireVulkan:request.requireVulkan,modelDirectory:request.modelDirectory,staging,clip:evidence.clip,inputSha256:evidence.inputSha256,prompt,schema,sampleCount:evidence.samples.length},signal);
   assertCurrent();
   if(response.model.inputSha256!==evidence.inputSha256)throw Error("模型候选与实际采样片不匹配。");
   const findings=decodeSemanticFindings(response.raw,target.targets,evidence.samples.length);
   let sheet:Awaited<ReturnType<typeof writeSemanticSheet>>|undefined;
   await publishNew(request.outputPath,".png",signal,async temporary=>{
    sheet=await writeSemanticSheet(evidence.pattern,evidence.samples.length,temporary,tools,signal);
    await verifyLive();assertCurrent();
   });
   published=true;assertCurrent();if(!sheet)throw Error("剧情采样证据未发布。");
   return {kind:"groupSemantic",projectId:request.projectId,revision:request.revision,episodeId:request.episodeId,assetId:request.assetId,requireVulkan:request.requireVulkan,shotIds:[...request.shotIds],requestId:request.requestId,startFrame:request.startFrame,endFrame:request.endFrame,path:request.outputPath,
    review:{assetId:asset.id,sourceSha256:asset.sha256,sourceByteLength:asset.byteLength,scriptRevision:target.scriptRevision,outlineId:target.outlineId,proposalId:target.proposalId,targets:target.targets,targetDigest:target.targetDigest,nativeTimeBase:native.base,nativeFrameCount:native.pts.length,samples:evidence.samples,sampleSelection,sampleBounds:selection.bounds,model:response.model,findings,orderConflicts:semanticOrderConflicts(findings),sheet}};
  }catch(error){if(published)await unlink(request.outputPath);throw error;}
  finally{if(this.active===job)this.active=undefined;if(staging)await rm(staging,{recursive:true,force:true});}
 }
}
