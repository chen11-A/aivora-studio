import {randomUUID} from "node:crypto";
import type {ProjectRepository} from "../core";
import type {TimelineDocument} from "../timeline";
import type {MediaTools} from "../media";
import type {ComfyLedger,ComfyState} from "../comfy";
import {inspectShotComfyRecovery,recoverShotComfy} from "../production/comfy-shot-job";
import {openScopedJobLedger,type LocalCancelScope} from "./local-cancel";

type Repo=ProjectRepository<TimelineDocument>;
type Prepared={id:string;revision:number;requestId:string;nativeId:string;receiptState:ComfyState;expires:number};
/** Independent exact-job launcher authorization. No provider, URL, receipt ID
 * or credential can be supplied by the tool caller. */
export class LocalRecovery {
 private prepared?:Prepared;
 constructor(private readonly repo:Repo,private readonly scope:LocalCancelScope,private readonly tools:MediaTools){}
 covers(jobId:string){return jobId===this.scope.jobId;}
 private inspect(ledger:ComfyLedger,jobId:string){
  if(!this.covers(jobId))throw Error("本次启动未授权恢复此本机任务");
  const local=this.repo.snapshot().production.jobs.find(j=>j.id===jobId);
  if(!local?.providerReceiptId)throw Error("缺少本机任务已受理回执");
  const owned=inspectShotComfyRecovery(this.repo,local.providerReceiptId,ledger);
  if(owned.job.target.targetId!==jobId)throw Error("本机任务归属不符");
  return owned;
 }
 status(jobId:string){
  try{const ledger=openScopedJobLedger(this.scope,true);try{
   const {receiptState,canRecover}=this.inspect(ledger,jobId);
   return {localReceiptState:receiptState,canRecover,recoveryReason:canRecover?"explicit_local_job_authority":"no_current_owned_accepted_receipt"};
  }finally{ledger.close();}}catch{return {canRecover:false,recoveryReason:"no_current_owned_accepted_receipt"};}
 }
 prepare(jobId:string,revision:number){
  this.prepared=undefined;
  const ledger=openScopedJobLedger(this.scope,true);
  try{
   const {job,nativeId,receiptState,canRecover}=this.inspect(ledger,jobId);
   if(!canRecover||!nativeId||this.repo.snapshot().revision!==revision)throw Error("本机任务无当前可恢复的已受理回执");
   const prep={id:randomUUID(),revision,requestId:job.id,nativeId,receiptState,expires:Date.now()+300_000};
   this.prepared=prep;
   return {jobId,preparationId:prep.id,localReceiptState:receiptState,requested:false,expiresSeconds:300,
    note:"仅核对同一个已受理本机任务的历史和实际结果。请确认，不重新派发、不自动采用。"};
  }finally{ledger.close();}
 }
 async apply(jobId:string,revision:number,preparationId:string){
  const prep=this.prepared;
  if(!this.covers(jobId)||!prep||prep.id!==preparationId||prep.revision!==revision||prep.expires<=Date.now())throw Error("本机任务恢复批准已失效");
  this.prepared=undefined;
  const ledger=openScopedJobLedger(this.scope,false);
  try{
   const {job,nativeId,receiptState,canRecover}=this.inspect(ledger,jobId);
   if(!canRecover||job.id!==prep.requestId||nativeId!==prep.nativeId||receiptState!==prep.receiptState||this.repo.snapshot().revision!==revision)
    throw Error("任务依据或状态已变化，请重新读取");
   const result=await recoverShotComfy(this.repo,job.id,{ledger,currentInstance:()=>job.instance,approvedJobId:null,mediaTools:this.tools,timeoutMs:20000});
   const snapshot=this.repo.snapshot(),local=snapshot.production.jobs.find(j=>j.id===jobId)!;
   return {jobId,revision:snapshot.revision,recovery:result.kind,projectStatus:local.status,
    ...(local.takeId?{takeId:local.takeId}:{}),...this.status(jobId),funding:"unverified",providerStatus:"unverified",
    note:"同一个本机任务的已核对状态；未新派发、未自动采用。"};
  }finally{ledger.close();}
 }
}
