import {randomUUID} from "node:crypto";
import {canonicalJson} from "../core/json";
import {discoverModels,type ModelCapability,type ProviderAccountScope} from "../providers";
import {makeOperatorChallenge,verifyOperatorStatement,type OperatorChallenge,type OperatorTrust,type SignedOperatorStatement} from "../providers/operator-promo";
import type {OperatorWorkerRequest} from "./operator-worker";
import type {WorkerRequest,WorkerResponse} from "./contracts";

type Preview=Extract<WorkerRequest,{kind:"previewDirectorRequest"}>;
type Dispatch=Extract<WorkerRequest,{kind:"dispatchDirectorCandidate"}>;
type Cancel=Extract<WorkerRequest,{kind:"cancelDirectorCandidate"}>;
type PreviewResponse=Extract<WorkerResponse,{kind:"directorRequestPreview"}>;
type Credential={accountId:string;credentialRevision:string;secret:string};
type Session={trust:OperatorTrust;credential:Credential;capability:ModelCapability;challenge:OperatorChallenge;preview:PreviewResponse};
type MainDeps={
 enabled:boolean;trust:()=>OperatorTrust;credential:(trust:OperatorTrust)=>Promise<Credential>;
 current:()=>{projectId:string;revision:number}|undefined;ledgerPath:string;
 send:(request:WorkerRequest)=>Promise<WorkerResponse>;
 internal:(request:OperatorWorkerRequest)=>Promise<WorkerResponse>;
 confirmRead:(trust:OperatorTrust)=>Promise<boolean>;
 readSigned:(challenge:OperatorChallenge)=>Promise<unknown|undefined>;
 confirmDispatch:(signed:SignedOperatorStatement)=>Promise<boolean>;
 transport?:typeof fetch;now?:()=>number;
};
/** Real main-process policy. Public renderer routes contain only existing
 * preview/request IDs; they cannot supply a trust root, signature or amount. */
export class OperatorMain{
 private started=false;private epoch=0;private session?:Session;private active?:OperatorChallenge;
 private readonly now:()=>number;
 constructor(private readonly deps:MainDeps){this.now=deps.now??Date.now;}
 private check(at:{projectId:string;revision:number},epoch:number){
  const current=this.deps.current();
  if(epoch!==this.epoch||!current||current.projectId!==at.projectId||current.revision!==at.revision)
   throw Error("独立操作员准备期间工程已变化。");
 }
 invalidate(requireConfirmation=false){
  this.epoch++;this.session=undefined;this.active=undefined;
  if(!this.started)return Promise.resolve();
  const unknown=()=>Error("本地授权已废止，但停止确认失败；实际任务状态未知，不会重试，不能承诺远端取消或退款。");
  return this.deps.internal({kind:"operatorInvalidate"}).then(response=>{
   if(requireConfirmation&&response.kind!=="cancelled")throw unknown();
  },()=>{if(requireConfirmation)throw unknown();});
 }
 async preview(request:Preview):Promise<WorkerResponse>{
  if(!this.deps.enabled)return this.deps.send(request);
  const prior=this.session;
  if(prior&&prior.challenge.projectId===request.projectId&&prior.challenge.revision===request.revision&&prior.challenge.expiresAt>this.now())
   return prior.preview;
  const base=await this.deps.send(request);
  if(base.kind!=="directorRequestPreview"||base.progress||base.request.data.unit)return base;
  if(this.started)return {...base,prepared:undefined};
  this.started=true;const epoch=this.epoch;
  try{
   this.check(request,epoch);
   const trust=this.deps.trust();
   const credential=await this.deps.credential(trust);
   if(!await this.deps.confirmRead(trust))return base;
   this.check(request,epoch);
   const account:ProviderAccountScope={provider:"openai",accountId:credential.accountId,credentialRevision:credential.credentialRevision,
    billingScope:"openai:"+trust.organizationId,remoteProjectId:trust.projectId,organizationId:trust.organizationId};
   const result=await discoverModels(account,{resolveCredential:()=>credential.secret,currentAccount:()=>account,
    transport:(url,init)=>(this.deps.transport??fetch)(url,{...init,redirect:"error"}),timeoutMs:20_000,now:this.now});
   this.check(request,epoch);
   if(!result.models.some(m=>m.id===trust.model.id&&(!m.shutdownDate||Date.parse(m.shutdownDate)>this.now())))
    throw Error("批准模型未在该真实 OpenAI 组织/项目的目录中列出。");
   const expiresAt=Math.min(this.now()+5*60_000,trust.model.expiresAt);
   const capability:ModelCapability={scope:{...account,operatorPromoOnly:true,model:trust.model.id,modelVersion:trust.model.version,apiVersion:"v1"},
    task:"director",sourceUrl:trust.model.sourceUrl,status:"verified",checkedAt:result.checkedAt,expiresAt};
   const sessionId=randomUUID();
   await this.deps.internal({kind:"operatorSeed",seed:{sessionId,projectId:request.projectId,revision:request.revision,
    trust,capability,credential:credential.secret,ledgerPath:this.deps.ledgerPath}});
   this.check(request,epoch);
   const prepared=await this.deps.send(request);
   this.check(request,epoch);
   if(prepared.kind!=="directorRequestPreview"||prepared.progress||!prepared.prepared||prepared.request.requestId!==base.request.requestId||
      prepared.prepared.provider!=="openai"||prepared.prepared.model!==trust.model.id||
      prepared.prepared.modelVersion!==trust.model.version)
    throw Error("没有唯一当前短导演请求；禁止派发。");
   const challenge=makeOperatorChallenge(trust,sessionId,capability.scope,{
    projectId:request.projectId,revision:request.revision,requestId:prepared.prepared.requestId,
    preparationId:prepared.prepared.preparationId,bodySha256:prepared.prepared.bodySha256,maxOutputTokens:prepared.request.job.maxOutputTokens},this.now());
   this.session={trust,credential,capability,challenge,preview:prepared};
   return prepared;
  }catch(error){this.invalidate();throw error;}
 }
 private matches(c:OperatorChallenge,request:Dispatch|Cancel){
  return request.projectId===c.projectId&&request.revision===c.revision&&request.requestId===c.requestId&&request.preparationId===c.preparationId;
 }
 async cancel(request:Cancel):Promise<WorkerResponse>{
  if(!this.deps.enabled||!this.started)return this.deps.send(request);
  const challenge=this.session?.challenge??this.active;
  if(!challenge||!this.matches(challenge,request))throw Error("没有匹配的当前独立操作员任务可取消。");
  await this.invalidate(true);
  return {kind:"cancelled"}; // Local cancellation, not remote cancellation or refund.
 }
 async dispatch(request:Dispatch):Promise<WorkerResponse>{
  if(!this.deps.enabled)return this.deps.send(request);
  const session=this.session;
  if(!session||!this.matches(session.challenge,request))throw Error("没有匹配本次独立操作员核证准备。");
  this.session=undefined;this.active=session.challenge;
  const {challenge,trust,credential}=session,epoch=this.epoch;
  const check=async()=>{
   this.check(request,epoch);
   if(request.projectId!==challenge.projectId||request.revision!==challenge.revision||
      request.requestId!==challenge.requestId||request.preparationId!==challenge.preparationId||
      challenge.expiresAt<=this.now()||session.capability.expiresAt<=this.now()||
      canonicalJson(this.deps.trust())!==canonicalJson(trust))throw Error("独立操作员请求依据已变化。");
   const actual=await this.deps.credential(trust);
   if(actual.accountId!==credential.accountId||actual.credentialRevision!==credential.credentialRevision||actual.secret!==credential.secret)
    throw Error("批准后的实际密钥或账户已变化。");
   this.check(request,epoch);
  };
  try{
   await check();
   const raw=await this.deps.readSigned(challenge);
   if(raw===undefined)return {kind:"cancelled"};
   const signed=verifyOperatorStatement(trust,challenge,raw,this.now());
   if(!await this.deps.confirmDispatch(signed))return {kind:"cancelled"};
   await check();verifyOperatorStatement(trust,challenge,signed,this.now());
   // A single private message installs and consumes the signed authorization
   // with the exact existing director dispatch; no publicly reusable grant.
   return await this.deps.internal({kind:"operatorDispatch",challenge,signed});
  }finally{this.invalidate();}
 }
}
