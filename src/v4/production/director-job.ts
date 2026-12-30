import {randomUUID} from "node:crypto";
import type {ProjectRepository,ProjectSnapshot} from "../core";
import {canonicalJson,detached} from "../core/json";
import type {DirectorUnitIntent} from "../core/director-draft";
import {currentAssetCandidates,currentOutline,PlannedSceneLocationError,type DirectorProposal} from "../film";
import {fingerprint} from "../media/process";
import {executeDirector,executeOpenAiText,prepareOpenAiRequest,prepareRequest,type PreparedRequest,type Target} from "../providers";
import {decodeDirectorResponse,directorScope,sourceHash,storyDigest,type DirectorRequest,type ReferenceEvidence} from "../story";
import {directorJsonBytes} from "../story/director-units";
import type {TimelineDocument} from "../timeline";
import type {OutlineAuthority,OutlinePreparedReview} from "./outline-session";
import {assembleDirectorDraft,inspectDirectorDraft,planDirectorDraft,unitTarget,type DraftPlan,type DirectorProgress} from "./director-draft-resume";

type Repo=ProjectRepository<TimelineDocument>;
type Snapshot=ProjectSnapshot<TimelineDocument>;
type DraftEntry={draft:DraftPlan;ordinal:number;ledgerId:string;scopeDigest:string;intent:DirectorUnitIntent};
type Pending={projectId:string;revision:number;compiled:DirectorRequest;request:PreparedRequest;preparationId:string;bounded?:DraftEntry};
export type DirectorPreview={request:DirectorRequest;prepared?:OutlinePreparedReview;progress?:DirectorProgress};
type DirectorDispatch={snapshot:Snapshot}|{preview:DirectorPreview};

function referenceCatalog(snapshot:Snapshot):ReferenceEvidence[]{
 return currentAssetCandidates(snapshot.film).map(candidate=>{
  const asset=snapshot.assets.find(item=>item.id===candidate.assetId&&item.kind==="image");
  if(!asset)throw Error("已采用参考素材不存在。");
  return {candidateId:candidate.id,entityId:candidate.entityId,assetId:asset.id,sha256:asset.sha256,role:candidate.role,variantId:candidate.variantId};
 });
}
function current(repo:Repo,entry:Pending):boolean{
 try{
  const snapshot=repo.snapshot(),basis=entry.bounded?.draft.manifest;
  return snapshot.project.id===entry.projectId&&snapshot.revision===entry.revision&&
   canonicalJson(directorScope(currentOutline(snapshot.film),referenceCatalog(snapshot)))===canonicalJson(basis?.scope??entry.compiled.data.scope)&&
   canonicalJson(snapshot.timeline.frameRate)===canonicalJson(entry.compiled.data.frameRate)&&(!basis||sourceHash(snapshot.project.scriptText)===basis.sourceHash);
 }catch{return false;}
}
async function verifyReferences(repo:Repo,references:readonly ReferenceEvidence[],signal:AbortSignal){
 // Only offered image identities, once per physical file; no image bytes in the model request.
 const refs=new Map(references.map(ref=>[ref.assetId,ref.sha256]));
 const snapshot=repo.snapshot();
 for(const [assetId,sha256] of refs){
  const actual=await fingerprint(repo.resolveAssetPath(assetId),signal),asset=snapshot.assets.find(item=>item.id===assetId)!;
  if(actual.sha256!==sha256||actual.byteLength!==asset.byteLength)throw Error("已采用参考素材的实际字节已变化，未使用其他素材替代。");
 }
}
function allOffered(draft:DraftPlan):ReferenceEvidence[]{
 return [...new Map(draft.plan.units.flatMap(unit=>unit.request.data.selectedReferences).map(ref=>[ref.candidateId,ref])).values()];
}
function plannedProposal(entry:Pending,result:ReturnType<typeof decodeDirectorResponse>):DirectorProposal{
 const shots=result.proposal.shots.map((shot,index)=>({...shot,id:result.proposal.id+":shot:"+(index+1)}));
 return {...result.proposal,shots,review:{
  sourceProposalId:result.proposal.id,preparedRequestId:entry.request.id,
  referenceDigest:result.scope.referenceDigest,references:entry.compiled.data.selectedReferences,
  shotReferences:result.shotReferences.map((row,index)=>({...row,shotId:shots[index]!.id})),
  proposedExpansions:result.proposedExpansions,
 }};
}
function preparedReview(entry:Pending):OutlinePreparedReview{
 const {request,preparationId}=entry;
 return {preparationId,requestId:request.id,provider:request.scope.provider??"google",
  model:request.scope.model,modelVersion:request.scope.modelVersion,bodySha256:sourceHash(request.body)};
}

/** Same rich compiler/decoder and credit/ledger authority for single requests
 * and bounded units. No automatic next request, retry, upload or adoption. */
export class DirectorSession {
 private pending?:Pending;
 private running=false;
 private controller?:AbortController;
 private failedBasis?:string;
 constructor(private readonly authority?:OutlineAuthority){}
 invalidate(){this.pending=undefined;this.controller?.abort();}
 private plan(repo:Repo){
  const snapshot=repo.snapshot(),stored=repo.directorDrafts().read(snapshot.revision);
  const draft=planDirectorDraft(snapshot,referenceCatalog(snapshot),stored?.manifest.bounds??this.authority?.directorRecovery?.localBounds);
  return {snapshot,stored,draft};
 }
 private prepare(compiled:DirectorRequest,target:Target):PreparedRequest|undefined{
  const cap=this.authority?.currentCapability();
  if(!cap)return;
  const attempt=storyDigest([target,cap.scope]),now=this.authority?.now?.()??Date.now();
  return cap.scope.provider==="openai"?prepareOpenAiRequest(cap,target,attempt,compiled.job,now):prepareRequest(cap,target,attempt,compiled.job,now);
 }
 preview(repo:Repo):DirectorPreview{
  const {snapshot,stored,draft}=this.plan(repo);
  const compiled=draft.plan.units[0]!.request;
  if(!stored&&!compiled.data.unit){
   const target:Target={projectId:snapshot.project.id,targetId:compiled.data.outline.id,revision:storyDigest([snapshot.revision,compiled.requestId])};
   if(!this.authority||this.running||this.failedBasis===target.revision)return {request:compiled};
   const request=this.prepare(compiled,target);if(!request)return {request:compiled};
   if(this.pending?.request.id!==request.id)this.pending={projectId:snapshot.project.id,revision:snapshot.revision,compiled,request,preparationId:randomUUID()};
   return {request:compiled,prepared:preparedReview(this.pending)};
  }
  const recovery=this.authority?.directorRecovery,ledger=recovery?.ledger()??null;
  const inspection=inspectDirectorDraft(draft,stored,ledger);
  const {progress}=inspection,ordinal=progress.next??Math.min(progress.completed,draft.plan.units.length-1);
  const request=draft.plan.units[ordinal]!.request,display={request,progress};
  const block=(message:string):DirectorPreview=>{
   if(!this.running)this.pending=undefined;
   return {request,progress:{draftId:progress.draftId,total:progress.total,completed:progress.completed,blocked:message}};
  };
  if(progress.blocked||progress.ready){if(!this.running)this.pending=undefined;return display;}
  if(this.running)return display;
  if(!recovery||!ledger)return block("仅完成本地有界规划；实际账本、模型上下文及输出限制尚未核实，禁止派发。");
  const prepared=this.prepare(request,unitTarget(draft,ordinal));
  if(!prepared||!recovery.verifyBounds(prepared))return block("当前真实模型上下文与输出限制未核实，不能准备本单元派发。");
  const ledgerId=sourceHash(ledger.identity()),scopeDigest=storyDigest(prepared.scope);
  const intent:DirectorUnitIntent={ordinal,requestId:prepared.id,compiledRequestId:request.requestId,targetRevision:prepared.target.revision,bodySha256:sourceHash(prepared.body)};
  const previous=stored?.units[ordinal];
  if(stored&&(stored.ledgerId!==ledgerId||stored.scopeDigest!==scopeDigest))return block("原草稿的实际账本或模型范围已变化，禁止替换请求。");
  if(ledger.find(prepared.id))return block("该单元已有账本记录，不允许重新派发。");
  if(previous&&(canonicalJson(previous.intent)!==canonicalJson(intent)||!recovery.confirmNotAccepted(prepared,ledger)))
   return block("已有持久发送意图；未核实原请求未被受理，禁止重新派发。");
  if(this.pending?.request.id!==prepared.id)this.pending={projectId:snapshot.project.id,revision:snapshot.revision,compiled:request,
   request:prepared,preparationId:randomUUID(),bounded:{draft,ordinal,ledgerId,scopeDigest,intent}};
  return {...display,prepared:preparedReview(this.pending)};
 }
 async dispatch(repo:Repo,requestId:string,preparationId:string,signal?:AbortSignal):Promise<DirectorDispatch>{
  if(!this.authority)throw Error("模型权限与赠金-only 资金证据未核实，禁止派发；无网络请求。");
  const entry=this.pending;
  if(this.running||!entry||entry.request.id!==requestId||entry.preparationId!==preparationId||
   this.failedBasis===entry.request.target.revision||!current(repo,entry))throw Error("导演请求不是当前后端准备的版本，不能重复派发。");
  const deps=this.authority.dependencies(entry.request,entry.preparationId);
  if(!deps)throw Error("缺少本次准备与精确请求的后台授权。");
  if(deps.ledger.find(requestId))throw Error("该请求已有账本记录，不自动重试。");
  const bounded=entry.bounded;
  const checkBounded=()=>{
   if(!bounded)return;
   const recovery=this.authority!.directorRecovery,ledger=recovery?.ledger();
   if(!ledger||deps.ledger!==ledger||sourceHash(ledger.identity())!==bounded.ledgerId||!recovery!.verifyBounds(entry.request))
    throw Error("实际账本或模型上下文与输出限制未核实，禁止派发。");
   const stored=repo.directorDrafts().read(entry.revision),inspection=inspectDirectorDraft(bounded.draft,stored,ledger);
   if(inspection.progress.next!==bounded.ordinal||stored&&(stored.scopeDigest!==bounded.scopeDigest||stored.ledgerId!==bounded.ledgerId))
    throw Error("导演草稿顺序或原模型范围已变化，禁止替换请求。");
   const previous=stored?.units[bounded.ordinal];
   if(previous&&(canonicalJson(previous.intent)!==canonicalJson(bounded.intent)||!recovery!.confirmNotAccepted(entry.request,ledger)))
    throw Error("已有发送意图，尚未核实未受理；禁止重新派发。");
  };
  this.running=true;
  const controller=new AbortController();this.controller=controller;
  const operationSignal=AbortSignal.any([controller.signal,...(signal?[signal]:[]),...(deps.signal?[deps.signal]:[])]);
  const currentTarget=(id:string):Target|null=>this.pending===entry&&id===entry.request.target.targetId&&current(repo,entry)?entry.request.target:null;
  const assertCurrent=()=>{
   if(operationSignal.aborted||!currentTarget(entry.request.target.targetId))throw Error("导演操作已取消或工程基准已变化，未写入工程。");
  };
  let locationConflict:PlannedSceneLocationError|undefined;
  try{
   assertCurrent();checkBounded();
   const offered=bounded?allOffered(bounded.draft):entry.compiled.data.selectedReferences;
   await verifyReferences(repo,offered,operationSignal);assertCurrent();checkBounded();
   // Commit the exact intent before the adapter can resolve a credential,
   // reserve global funds or send. Project and global ledger are NOT atomic.
   if(bounded)repo.directorDrafts().recordIntent(bounded.draft.manifest,bounded.ledgerId,bounded.scopeDigest,bounded.intent);
   const validate=(value:unknown)=>{
    try{
     if(bounded&&directorJsonBytes(value)>bounded.draft.plan.bounds.maxReplyBytes)throw Error("导演单元返回超过本地大小预算。");
     return {candidate:decodeDirectorResponse(entry.compiled,value,entry.compiled.data.scope),payload:detached(value)};
    }catch(error){if(error instanceof PlannedSceneLocationError)locationConflict=error;throw error;}
   };
   const execution={...deps,currentTarget,signal:operationSignal};
   const result=entry.request.scope.provider==="openai"?await executeOpenAiText(entry.request,execution,validate):
    await executeDirector(entry.request,execution,validate);
   if(result.kind!=="candidate")throw Error("导演回片已过期，未写入工程。");
   assertCurrent();await verifyReferences(repo,offered,operationSignal);assertCurrent();
   const receipt=deps.ledger.find(requestId);
   if(!receipt||receipt.state!=="candidate"||receipt.response_id!==result.responseId||receipt.target_revision!==entry.request.target.revision)
    throw Error("导演候选缺少与本次确切请求匹配的账本记录。");
   if(bounded){
    const value=result.candidate.payload,sha256=storyDigest(value);
    if(receipt.validated_payload_sha256!==sha256)throw Error("导演回片缺少独立账本的匹配内容摘要，未保存候选。");
    repo.directorDrafts().recordPayload(bounded.draft.manifest,bounded.intent,{responseId:result.responseId,sha256,value});
    const inspection=inspectDirectorDraft(bounded.draft,repo.directorDrafts().read(entry.revision),deps.ledger);
    if(inspection.progress.ready){
     const saved=this.finish(repo,bounded.draft,inspection,referenceCatalog(repo.snapshot()));
     this.pending=undefined;return {snapshot:saved};
    }
    this.pending=undefined;
    // Explicit next preview/approval only, not a newly prepared charge.
    return {preview:{request:bounded.draft.plan.units[inspection.progress.next??bounded.ordinal]!.request,progress:inspection.progress}};
   }
   repo.execute({expectedRevision:entry.revision,operationId:"director-inbox:"+entry.request.id,
    command:{type:"addDirectorProposal",proposal:plannedProposal(entry,result.candidate.candidate)}});
   this.pending=undefined;
   return {snapshot:repo.snapshot()};
  }catch(error){
   if(bounded)this.pending=undefined; // no old lease can be revived after a failed/cancelled attempt
   else if(deps.ledger.find(requestId))this.failedBasis=entry.request.target.revision;
   if(locationConflict&&error instanceof Error&&/^(导演候选未通过本地结构或业务校验|返回未通过本地业务校验)。$/u.test(error.message))throw locationConflict;
   throw error;
  }finally{this.running=false;this.controller=undefined;}
 }
 private finish(repo:Repo,draft:DraftPlan,inspection:ReturnType<typeof inspectDirectorDraft>,references:ReferenceEvidence[]):Snapshot{
  if(!inspection.progress.ready)throw Error("导演单元候选尚未全部核实。");
  const proposal=assembleDirectorDraft(draft,inspection.verified,repo.snapshot(),references);
  return repo.execute({expectedRevision:draft.manifest.revision,operationId:"director-draft:"+draft.manifest.id,command:{type:"addDirectorProposal",proposal}});
 }
 async finalize(repo:Repo,draftId:string,signal?:AbortSignal):Promise<Snapshot>{
  const recovery=this.authority?.directorRecovery,ledger=recovery?.ledger();
  if(this.running||!ledger)throw Error("没有可核实的完整导演草稿。");
  const {snapshot,stored,draft}=this.plan(repo);
  if(!stored||draft.manifest.id!==draftId)throw Error("导演草稿工程修订已变化。");
  const inspection=inspectDirectorDraft(draft,stored,ledger);
  if(!inspection.progress.ready)throw Error(inspection.progress.blocked??"导演草稿尚未完整。");
  const operationSignal=signal??new AbortController().signal;
  await verifyReferences(repo,allOffered(draft),operationSignal);
  if(operationSignal.aborted||repo.snapshot().revision!==snapshot.revision||recovery!.ledger()!==ledger)throw Error("导演草稿操作已取消或原依据变化。");
  return this.finish(repo,draft,inspectDirectorDraft(draft,repo.directorDrafts().read(snapshot.revision),ledger),referenceCatalog(repo.snapshot()));
 }
 cancel(repo:Repo,requestId:string,preparationId:string){
  const entry=this.pending;
  if(!entry||entry.request.id!==requestId||entry.preparationId!==preparationId||!current(repo,entry))throw Error("没有匹配的当前导演请求可取消。");
  this.invalidate();
 }
}

