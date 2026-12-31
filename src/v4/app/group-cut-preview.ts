import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {unlink} from "node:fs/promises";
import {fingerprint} from "../media/process";
import type {DesktopResponse,WorkerRequest,WorkerResponse} from "./contracts";
import type {GroupCutRequest,ReleaseGroupCuts} from "./group-cut-contract";

type Lease={request:GroupCutRequest;workerId:string;path:string;url?:string};
type Dependencies={send(request:WorkerRequest):Promise<WorkerResponse>;cancel(request:ReleaseGroupCuts):Promise<unknown>|undefined;publish(path:string):string;revoke(url:string):void};

/** Main exclusively owns the evidence path and URL. Late/cancelled results cannot republish. */
export class GroupCutPreviewSession{
 private current?:Lease;
 constructor(private readonly deps:Dependencies){}
 release(request?:ReleaseGroupCuts){
  const old=this.current;
  if(!old||(request&&(request.requestId!==old.request.requestId||request.projectId!==old.request.projectId||request.revision!==old.request.revision)))return;
  this.current=undefined;
  if(old.url)this.deps.revoke(old.url);
  else void this.deps.cancel({kind:"releaseGroupCuts",requestId:old.workerId,projectId:old.request.projectId,revision:old.request.revision})?.catch(()=>{});
 }
 async prepare(request:GroupCutRequest,cacheRoot:string):Promise<DesktopResponse>{
  this.release();
  const lease:Lease={request,workerId:randomUUID(),path:join(cacheRoot,randomUUID()+".png")};
  this.current=lease;
  let published=false;
  try{
   // Build a narrow request rather than forwarding incidental renderer fields.
   const {projectId,revision,episodeId,assetId}=request;
   const result=await this.deps.send({kind:"groupCuts",projectId,revision,episodeId,assetId,requestId:lease.workerId,outputPath:lease.path});
   if(this.current!==lease)return {kind:"cancelled"};
   if(result.kind!=="groupCuts"||result.projectId!==projectId||result.revision!==revision||result.episodeId!==episodeId||result.assetId!==assetId||result.review.assetId!==assetId||result.requestId!==lease.workerId)throw Error("切点候选回执已失效。");
   if(result.review.sheet){
    if(result.path!==lease.path)throw Error("切点证据路径无效。");
    const actual=await fingerprint(lease.path);
    if(actual.sha256!==result.review.sheet.sha256||actual.byteLength!==result.review.sheet.byteLength)throw Error("切点证据实际内容校验失败。");
    if(this.current!==lease)return {kind:"cancelled"};
    lease.url=this.deps.publish(lease.path);published=true;
   }else if(result.path||result.review.candidates.length)throw Error("切点相邻证据不完整。");
   return {kind:"groupCuts",projectId,revision,episodeId,assetId,requestId:request.requestId,review:result.review,...(lease.url?{url:lease.url}:{})};
  }catch(error){
   if(this.current!==lease)return {kind:"cancelled"};
   throw error;
  }finally{
   if(!published){if(this.current===lease)this.current=undefined;await unlink(lease.path).catch((error:NodeJS.ErrnoException)=>{if(error.code!=="ENOENT")throw error;});}
  }
 }
}
