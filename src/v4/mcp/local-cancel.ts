import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ProjectRepository } from "../core";
import type { TimelineDocument } from "../timeline";
import { ComfyLedger } from "../comfy";
import { cancelShotComfy, inspectShotComfyCancellation } from "../production/comfy-shot-job";

type Repo=ProjectRepository<TimelineDocument>;
type Identity={dev:bigint;ino:bigint};
export type LocalCancelScope={ledgerPath:string;identity:Identity;jobId:string};
const fileIdentity=(path:string):Identity=>{
  const info=lstatSync(path,{bigint:true});
  if(!info.isFile()||info.isSymbolicLink()||realpathSync(path)!==path)throw Error("需要既有真实桌面任务账本。");
  return {dev:info.dev,ino:info.ino};
};
/** This is an additional, exact-job permission from the trusted local launcher.
 * It cannot be supplied or widened in any JSON-RPC request. */
export function approveLocalCancel(profile:string,jobId:string):LocalCancelScope {
  if(!isAbsolute(profile)||!jobId.trim()||jobId.length>128||jobId.includes("\0"))throw Error("本机取消授权参数无效。");
  const dir=realpathSync(profile);
  if(dir!==resolve(profile)||!lstatSync(dir).isDirectory())throw Error("需要真实桌面数据目录。");
  const ledgerPath=join(dir,"comfy-jobs.v1.sqlite");
  return {ledgerPath,identity:fileIdentity(ledgerPath),jobId};
}
export function openScopedJobLedger(scope:LocalCancelScope,readOnly:boolean){
  const now=fileIdentity(scope.ledgerPath);
  if(now.dev!==scope.identity.dev||now.ino!==scope.identity.ino)throw Error("本机任务账本已替换，请重新授权。");
  return new ComfyLedger(scope.ledgerPath,readOnly);
}
type Prepared={id:string;revision:number;requestId:string;nativeId:string;expires:number};
export class LocalCancellation {
  private prepared?:Prepared;
  constructor(private readonly repo:Repo,private readonly scope:LocalCancelScope) {}
  private open(readOnly:boolean){return openScopedJobLedger(this.scope,readOnly);}
  private inspect(ledger:ComfyLedger,jobId:string){
    if(jobId!==this.scope.jobId)throw Error("本次启动未授权取消该镜头任务。");
    const local=this.repo.snapshot().production.jobs.find(j=>j.id===jobId);
    if(!local?.providerReceiptId)throw Error("缺少本机任务回执。");
    const owned=inspectShotComfyCancellation(this.repo,local.providerReceiptId,ledger);
    if(owned.job.target.targetId!==jobId)throw Error("本机任务归属不符。");
    return owned;
  }
  covers(jobId:string):boolean { return jobId===this.scope.jobId; }
  canCancel(jobId:string):boolean {
    if(jobId!==this.scope.jobId)return false;
    try{const ledger=this.open(true);try{this.inspect(ledger,jobId);return true;}finally{ledger.close();}}
    catch{return false;}
  }
  prepare(jobId:string,revision:number){
    this.prepared=undefined;
    const ledger=this.open(true);
    try{
      const {job,nativeId}=this.inspect(ledger,jobId);
      if(this.repo.snapshot().revision!==revision)throw Error("工程依据已变化，请重新读取。");
      const prep={id:randomUUID(),revision,requestId:job.id,nativeId,expires:Date.now()+300_000};
      this.prepared=prep;
      return {jobId,preparationId:prep.id,requested:false,expiresSeconds:300,
        note:"仅允许停止本机已受理的该任务。请向用户确认；实际终态须由 Worker 历史核验。"};
    }finally{ledger.close();}
  }
  async apply(jobId:string,revision:number,preparationId:string){
    const prep=this.prepared;
    if(jobId!==this.scope.jobId||!prep||prep.id!==preparationId||prep.revision!==revision||prep.expires<=Date.now())throw Error("本机取消批准已失效。");
    this.prepared=undefined; // No retry of an ambiguous cancellation.
    const ledger=this.open(false);
    try{
      const {job,nativeId}=this.inspect(ledger,jobId);
      if(job.id!==prep.requestId||nativeId!==prep.nativeId||this.repo.snapshot().revision!==revision)throw Error("任务依据已变化，请重新读取。");
      const result=await cancelShotComfy(this.repo,job.id,{ledger,currentInstance:()=>job.instance,timeoutMs:20000});
      return {jobId,cancellation:result.kind==="cancel-requested"?"requested":"unconfirmed",confirmed:false,canCancel:false,
        note:"未证明任务已经取消；请在桌面查询同一任务的原生历史。"};
    }finally{ledger.close();}
  }
}
