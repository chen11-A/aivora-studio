import {randomUUID} from "node:crypto";
import type {ProjectRepository,ProjectSnapshot} from "../core";
import {canonicalJson} from "../core/json";
import {currentAssetCandidates,currentOutline,PlannedSceneLocationError,type DirectorProposal} from "../film";
import {fingerprint} from "../media/process";
import {executeDirector,executeOpenAiText,prepareOpenAiRequest,prepareRequest,type PreparedRequest,type Target} from "../providers";
import {compileDirectorRequest,decodeDirectorResponse,directorScope,sourceHash,storyDigest,type DirectorRequest,type ReferenceEvidence} from "../story";
import type {TimelineDocument} from "../timeline";
import type {OutlineAuthority,OutlinePreparedReview} from "./outline-session";

type Repo=ProjectRepository<TimelineDocument>;
type Snapshot=ProjectSnapshot<TimelineDocument>;
type Pending={projectId:string;revision:number;compiled:DirectorRequest;request:PreparedRequest;preparationId:string};

function referenceCatalog(snapshot:Snapshot):ReferenceEvidence[]{
 return currentAssetCandidates(snapshot.film).map(candidate=>{
  const asset=snapshot.assets.find(item=>item.id===candidate.assetId&&item.kind==="image");
  if(!asset)throw Error("已采用参考素材不存在。");
  return {candidateId:candidate.id,entityId:candidate.entityId,assetId:asset.id,sha256:asset.sha256,role:candidate.role,variantId:candidate.variantId};
 });
}
function compileCurrent(snapshot:Snapshot):DirectorRequest{
 const outline=currentOutline(snapshot.film),selectedReferences=referenceCatalog(snapshot),frameRate=snapshot.timeline.frameRate;
 const planId="director:"+storyDigest([snapshot.project.id,snapshot.revision,directorScope(outline,selectedReferences),frameRate]);
 return compileDirectorRequest({outline,scriptRevision:outline.scriptRevision,planId,selectedReferences,frameRate,maxOutputTokens:8192});
}
function current(repo:Repo,entry:Pending):boolean{
 try{
  const snapshot=repo.snapshot();
  return snapshot.project.id===entry.projectId&&snapshot.revision===entry.revision&&
   canonicalJson(directorScope(currentOutline(snapshot.film),referenceCatalog(snapshot)))===canonicalJson(entry.compiled.data.scope)&&
   canonicalJson(snapshot.timeline.frameRate)===canonicalJson(entry.compiled.data.frameRate);
 }catch{return false;}
}
async function verifyReferences(repo:Repo,entry:Pending,signal:AbortSignal){
 // Only offered image identities, once per physical file; no image bytes in the model request.
 const refs=new Map(entry.compiled.data.selectedReferences.map(ref=>[ref.assetId,ref.sha256]));
 const snapshot=repo.snapshot();
 for(const [assetId,sha256] of refs){
  const actual=await fingerprint(repo.resolveAssetPath(assetId),signal),asset=snapshot.assets.find(item=>item.id===assetId)!;
  if(actual.sha256!==sha256||actual.byteLength!==asset.byteLength)throw Error("已采用参考素材的实际字节已变化，未使用其他素材替代。");
 }
}
function plannedProposal(entry:Pending,result:ReturnType<typeof decodeDirectorResponse>):DirectorProposal{
 // Model shot IDs are local to the model response. Namespace the durable
 // project shot IDs by this new proposal so old adopted takes cannot be
 // accidentally reinterpreted as the model's new shot.
 const shots=result.proposal.shots.map((shot,index)=>({...shot,id:result.proposal.id+":shot:"+(index+1)}));
 return {...result.proposal,shots,review:{
  sourceProposalId:result.proposal.id,preparedRequestId:entry.request.id,
  referenceDigest:result.scope.referenceDigest,references:entry.compiled.data.selectedReferences,
  shotReferences:result.shotReferences.map((row,index)=>({...row,shotId:shots[index]!.id})),
  proposedExpansions:result.proposedExpansions,
 }};
}

/** Shared rich compiler/decoder and existing single-request credit/ledger
 * authority. The shipped Worker supplies no authority. No second protocol,
 * credential source, transport, automatic attempt or automatic adoption. */
export class DirectorSession {
 private pending?:Pending;
 private running=false;
 private controller?:AbortController;
 private failedBasis?:string;
 constructor(private readonly authority?:OutlineAuthority){}
 invalidate(){this.pending=undefined;this.controller?.abort();}
 preview(repo:Repo){
  const snapshot=repo.snapshot(),compiled=compileCurrent(snapshot);
  const target:Target={projectId:snapshot.project.id,targetId:compiled.data.outline.id,
   revision:storyDigest([snapshot.revision,compiled.requestId])};
  if(!this.authority||this.running||this.failedBasis===target.revision)return {request:compiled};
  const cap=this.authority.currentCapability();
  if(!cap)return {request:compiled};
  const attempt=storyDigest([target,cap.scope]),now=this.authority.now?.()??Date.now();
  const request=cap.scope.provider==="openai"?prepareOpenAiRequest(cap,target,attempt,compiled.job,now):
   prepareRequest(cap,target,attempt,compiled.job,now);
  if(this.pending?.request.id!==request.id)this.pending={projectId:snapshot.project.id,revision:snapshot.revision,compiled,request,preparationId:randomUUID()};
  const prepared:OutlinePreparedReview={preparationId:this.pending.preparationId,requestId:request.id,provider:request.scope.provider??"google",
   model:request.scope.model,modelVersion:request.scope.modelVersion,bodySha256:sourceHash(request.body)};
  return {request:compiled,prepared};
 }
 async dispatch(repo:Repo,requestId:string,preparationId:string,signal?:AbortSignal):Promise<Snapshot>{
  if(!this.authority)throw Error("模型权限与赠金-only 资金证据未核实，禁止派发；无网络请求。");
  const entry=this.pending;
  if(this.running||!entry||entry.request.id!==requestId||entry.preparationId!==preparationId||
   this.failedBasis===entry.request.target.revision||!current(repo,entry))throw Error("导演请求不是当前后端准备的版本，不能重复派发。");
  const deps=this.authority.dependencies(entry.request,entry.preparationId);
  if(!deps)throw Error("缺少本次准备与精确请求的后台授权。");
  if(deps.ledger.find(requestId))throw Error("该请求已有账本记录，不自动重试。");
  this.running=true;
  const controller=new AbortController();this.controller=controller;
  const operationSignal=AbortSignal.any([controller.signal,...(signal?[signal]:[]),...(deps.signal?[deps.signal]:[])]);
  const currentTarget=(id:string):Target|null=>this.pending===entry&&id===entry.request.target.targetId&&current(repo,entry)?entry.request.target:null;
  const assertCurrent=()=>{
   if(operationSignal.aborted||!currentTarget(entry.request.target.targetId))throw Error("导演操作已取消或工程基准已变化，未写入工程。");
  };
  let locationConflict:PlannedSceneLocationError|undefined;
  try{
   assertCurrent();await verifyReferences(repo,entry,operationSignal);assertCurrent();
   const validate=(value:unknown)=>{
    try{return decodeDirectorResponse(entry.compiled,value,entry.compiled.data.scope);}
    catch(error){if(error instanceof PlannedSceneLocationError)locationConflict=error;throw error;}
   };
   const execution={...deps,currentTarget,signal:operationSignal};
   const result=entry.request.scope.provider==="openai"?await executeOpenAiText(entry.request,execution,validate):
    await executeDirector(entry.request,execution,validate);
   if(result.kind!=="candidate")throw Error("导演回片已过期，未写入工程。");
   assertCurrent();await verifyReferences(repo,entry,operationSignal);assertCurrent();
   const receipt=deps.ledger.find(requestId);
   if(!receipt||receipt.state!=="candidate"||receipt.response_id!==result.responseId||receipt.target_revision!==entry.request.target.revision)
    throw Error("导演候选缺少与本次确切请求匹配的账本记录。");
   repo.execute({expectedRevision:entry.revision,operationId:"director-inbox:"+entry.request.id,
    command:{type:"addDirectorProposal",proposal:plannedProposal(entry,result.candidate)}});
   this.pending=undefined;
   return repo.snapshot();
  }catch(error){
   if(deps.ledger.find(requestId))this.failedBasis=entry.request.target.revision;
   // The adapters intentionally hide arbitrary model/validator content.
   // Surface only this fixed, local, actionable location conflict.
   if(locationConflict&&error instanceof Error&&/^(导演候选未通过本地结构或业务校验|返回未通过本地业务校验)。$/u.test(error.message))throw locationConflict;
   throw error;
  }finally{this.running=false;this.controller=undefined;}
 }
 cancel(repo:Repo,requestId:string,preparationId:string){
  const entry=this.pending;
  if(!entry||entry.request.id!==requestId||entry.preparationId!==preparationId||!current(repo,entry))throw Error("没有匹配的当前导演请求可取消。");
  this.invalidate();
 }
}
