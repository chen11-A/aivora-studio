import { randomUUID } from "node:crypto";
import type { ProjectRepository, ProjectSnapshot } from "../core";
import type { DirectorUnitBounds } from "../story/director-units";
import type { TimelineDocument } from "../timeline";
import { canonicalJson, detached } from "../core/json";
import { executeDirector, executeOpenAiText, prepareRequest, prepareOpenAiRequest,
  type DispatchLedger, type ExecutionDependencies, type ModelCapability, type PreparedRequest, type Target } from "../providers";
import { accountWhitespaceChunk, assembleFilmOutline, compileOutlineRequest, confirmOutlineSpeakers,
  decodeOutlineResponse, sourceHash, storyDigest, type ApprovedSegmentation, type DecodedOutlineChunk,
  type OutlineCandidate } from "../story";

type Repo=ProjectRepository<TimelineDocument>;
type Snapshot=ProjectSnapshot<TimelineDocument>;
/** Trusted backend only. The production Worker has no such authority until the
 * actual capability, request-specific approval and enforced grant-only proof exist.
 * Never derive this dependency from IPC, settings drafts, environment or balance. */
export type OutlineAuthority={
  currentCapability():ModelCapability|null;
  /** Must freshly authorize this local preparation as well as the exact stable provider request. */
  dependencies(request:PreparedRequest,preparationId:string):Omit<ExecutionDependencies,"currentTarget">|null;
  now?():number;
  /** Optional trusted bounded-director composition; never obtained from renderer,
   * settings or environment. The supplied ledger must be the current authoritative
   * global ledger, not a copied/rolled-back database. The UUID is only a hint.
   * An old intent with no row requires independent proof of nonacceptance. */
  directorRecovery?:{
    localBounds?:DirectorUnitBounds;
    ledger():DispatchLedger|null;
    verifyBounds(request:PreparedRequest):boolean;
    confirmNotAccepted(request:PreparedRequest,ledger:DispatchLedger):boolean;
  };
};
export type OutlinePreparedReview={preparationId:string;requestId:string;provider:string;model:string;modelVersion:string;bodySha256:string};
export type OutlineProgress={
  approvalId:string;completedChunkIds:string[];nextChunkId?:string;
  candidate?:{id:string;value:OutlineCandidate};
};
type Pending={preparationId:string;compiled:ReturnType<typeof compileOutlineRequest>;request:PreparedRequest};

export class OutlineSession{
  private readonly source:ApprovedSegmentation;
  private readonly projectId:string;
  private readonly revision:number;
  private readonly initialEntities:NonNullable<Snapshot["film"]["outline"]>["entities"];
  private results:DecodedOutlineChunk[]=[];
  private pending?:Pending;
  private candidate?:NonNullable<OutlineProgress["candidate"]>;
  private active=true;
  private running=false;
  private controller?:AbortController;
  private failed=false;
  constructor(snapshot:Snapshot,source:ApprovedSegmentation,private readonly authority?:OutlineAuthority){
    this.projectId=snapshot.project.id;this.revision=snapshot.revision;this.source=detached(source);
    this.initialEntities=detached(snapshot.film.outline?.scriptRevision===snapshot.film.scriptRevision?snapshot.film.outline.entities:[]);
    this.results=this.withWhitespace([]);
  }
  matches(snapshot:Snapshot,approvalId:string):boolean{
    return this.active&&snapshot.project.id===this.projectId&&snapshot.revision===this.revision&&
      snapshot.film.scriptRevision===this.source.scriptRevision&&snapshot.project.scriptText===this.source.text&&
      approvalId===this.source.scope.approvalId;
  }
  invalidate(){this.active=false;this.controller?.abort();}
  private check(repo:Repo,approvalId:string):Snapshot{
    const snapshot=repo.snapshot();
    if(!this.matches(snapshot,approvalId))throw Error("原文分块确认或工程修订已变化。");
    return snapshot;
  }
  private withWhitespace(results:DecodedOutlineChunk[]){
    const next=[...results];
    while(next.length<this.source.chunks.length){
      const chunk=this.source.chunks[next.length]!;
      if(this.source.text.slice(chunk.start,chunk.end).trim())break;
      next.push(accountWhitespaceChunk(this.source,chunk.id));
    }
    return next;
  }
  progress():OutlineProgress{
    return detached({approvalId:this.source.scope.approvalId,completedChunkIds:this.results.map(item=>item.chunk.id),
      nextChunkId:this.source.chunks[this.results.length]?.id,candidate:this.candidate});
  }
  preview(repo:Repo,approvalId:string,chunkId:string){
    const snapshot=this.check(repo,approvalId);
    const index=this.source.chunks.findIndex(c=>c.id===chunkId);
    const prior=this.results.slice(0,Math.max(0,index)).filter(c=>c.beats.length).at(-1);
    const continuationScene=prior?.scenes.find(s=>s.id===prior.beats.at(-1)?.sceneId);
    const compiled=compileOutlineRequest(this.source,chunkId,{episodes:snapshot.episodes,
      knownEntities:prior?.entities??this.initialEntities,continuationScene,provisionalCatalog:!!prior,maxOutputTokens:8192});
    const progress=this.progress();
    // Arbitrary approved chunks remain locally inspectable, but only the next
    // unresolved nonblank chunk may be prepared for a real request.
    if(!this.authority||this.failed||this.running||chunkId!==progress.nextChunkId)return {request:compiled,progress};
    const capability=this.authority.currentCapability();
    if(!capability)return {request:compiled,progress};
    const target:Target={projectId:this.projectId,targetId:chunkId,
      revision:storyDigest([this.revision,this.source.scope,compiled.requestId])};
    // No silent fresh attempt after re-opening the same approved scope.
    const attempt=storyDigest([target,capability.scope]);
    const now=this.authority.now?.()??Date.now();
    const request=capability.scope.provider==="openai"?prepareOpenAiRequest(capability,target,attempt,compiled.job,now):
      prepareRequest(capability,target,attempt,compiled.job,now);
    // The stable request ID protects the ledger across restarts. A separate
    // local lease protects cancellation even when a preview was already queued.
    if(this.pending?.request.id!==request.id)this.pending={preparationId:randomUUID(),compiled,request};
    const prepared:OutlinePreparedReview={preparationId:this.pending.preparationId,requestId:request.id,provider:request.scope.provider??"google",
      model:request.scope.model,modelVersion:request.scope.modelVersion,bodySha256:sourceHash(request.body)};
    return {request:compiled,progress,prepared};
  }
  async dispatch(repo:Repo,approvalId:string,requestId:string,preparationId:string,signal?:AbortSignal):Promise<OutlineProgress>{
    this.check(repo,approvalId);
    if(!this.authority)throw Error("模型权限与赠金-only 资金证据未核实，禁止派发；无网络请求。");
    const pending=this.pending;
    if(this.running||this.failed||!pending||pending.preparationId!==preparationId||pending.request.id!==requestId||
      pending.compiled.data.chunk.id!==this.progress().nextChunkId)throw Error("纲要请求不是当前准备的下一分块，不能重复派发。");
    const deps=this.authority.dependencies(pending.request,pending.preparationId);
    if(!deps)throw Error("缺少绑定本次请求的后台授权和可信赠金证明。");
    if(deps.ledger.find(requestId))throw Error("该请求已有账本记录，不自动重试。");
    this.running=true;
    const controller=new AbortController();this.controller=controller;
    const currentTarget=(id:string):Target|null=>{
      try{return id===pending.request.target.targetId&&this.pending===pending&&this.matches(repo.snapshot(),approvalId)?
        pending.request.target:null;}catch{return null;}
    };
    const execution={...deps,currentTarget,signal:AbortSignal.any([controller.signal,...(deps.signal?[deps.signal]:[]),...(signal?[signal]:[])])};
    try{
      const validate=(value:unknown)=>decodeOutlineResponse(pending.compiled,value,this.source.scope);
      const result=pending.request.scope.provider==="openai"?await executeOpenAiText(pending.request,execution,validate):
        await executeDirector(pending.request,execution,validate);
      if(result.kind!=="candidate"||!currentTarget(pending.request.target.targetId)||execution.signal?.aborted)
        throw Error("纲要回片已过期或操作已取消，未写入工程。");
      const next=this.withWhitespace([...this.results,result.candidate]);
      this.checkPrefix(next);
      let complete:typeof this.candidate;
      if(next.length===this.source.chunks.length){
        const value=assembleFilmOutline(this.source,next,randomUUID());
        complete={id:storyDigest(value),value};
      }
      // Publish session-local progress only after successful validation. Neither
      // a single chunk nor the assembled candidate mutates the repository.
      this.results=next;this.candidate=complete;this.pending=undefined;
      return this.progress();
    }catch(error){
      // A possibly charged request may not be replaced by a fresh request, even
      // if local business validation or assembly failed after receipt.
      if(deps.ledger.find(requestId))this.failed=true;
      throw error;
    }finally{this.running=false;this.controller=undefined;}
  }
  cancel(repo:Repo,approvalId:string,requestId:string,preparationId:string){
    this.check(repo,approvalId);
    if(!this.pending||this.pending.preparationId!==preparationId||this.pending.request.id!==requestId)throw Error("没有匹配的当前纲要请求可取消。");
    // Revoke this lease permanently, including a dispatch that was queued
    // before cancellation. A repeated preview cannot revive its lease.
    this.pending=undefined;this.controller?.abort();
  }
  private checkPrefix(chunks:readonly DecodedOutlineChunk[]){
    const scenes=new Map<string,string>(), entities=new Map<string,string>(), names=new Map<string,string>(), beats=new Set<string>();
    for(const chunk of chunks){
      for(const entity of chunk.entities){
        const content=canonicalJson(entity),name=canonicalJson([entity.kind,entity.name]);
        if(entities.has(entity.id)&&entities.get(entity.id)!==content||
          names.has(name)&&names.get(name)!==entity.id)throw Error("分块身份存在冲突或同名身份，需人工核对，未自动合并。");
        entities.set(entity.id,content);names.set(name,entity.id);
      }
      for(const scene of chunk.scenes){
        const content=canonicalJson(scene);
        if(scenes.has(scene.id)&&scenes.get(scene.id)!==content)throw Error("分块场次身份冲突，需人工核对。");
        scenes.set(scene.id,content);
      }
      for(const beat of chunk.beats){
        if(beats.has(beat.id))throw Error("分块节拍 ID 重复，未自动合并。");
        beats.add(beat.id);
      }
    }
  }
  confirm(repo:Repo,approvalId:string,candidateId:string,confirmations:readonly {beatId:string;speakerId:string}[]){
    this.check(repo,approvalId);
    if(this.running||!this.candidate||this.candidate.id!==candidateId)throw Error("没有当前完整纲要候选可确认。");
    const outline=confirmOutlineSpeakers(this.candidate.value,confirmations);
    repo.execute({expectedRevision:this.revision,operationId:"outline-confirm:"+candidateId,command:{type:"setFilmOutline",outline}});
    this.invalidate();
    return repo.snapshot();
  }
}
