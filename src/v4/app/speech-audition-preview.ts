import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {unlink} from "node:fs/promises";
import {fingerprint} from "../media/process";
import type {DesktopResponse,WorkerRequest,WorkerResponse} from "./contracts";
import type {SpeechAuditionRequest,ReleaseSpeechAudition} from "./speech-audition-contract";

type Lease={request:SpeechAuditionRequest;workerId:string;path:string;url?:string};
type Dependencies={
 send(request:WorkerRequest):Promise<WorkerResponse>;
 cancel(request:ReleaseSpeechAudition):Promise<unknown>|undefined;
 publish(path:string):string;
 revoke(url:string):void;
};

/** Main owns every cache path and private URL. A released/late request cannot
 * resurrect a player, even if a Worker finishes after cancellation. */
export class SpeechAuditionPreviewSession{
 private current?:Lease;
 constructor(private readonly deps:Dependencies){}
 release(request?:ReleaseSpeechAudition){
  const old=this.current;
  if(!old||(request&&(request.requestId!==old.request.requestId||request.projectId!==old.request.projectId||request.revision!==old.request.revision)))return;
  this.current=undefined;
  if(old.url)this.deps.revoke(old.url);
  else void this.deps.cancel({kind:"releaseSpeechAudition",requestId:old.workerId,projectId:old.request.projectId,revision:old.request.revision})?.catch(()=>{});
 }
 async prepare(request:SpeechAuditionRequest,cacheRoot:string):Promise<DesktopResponse>{
  this.release();
  const lease:Lease={request,workerId:randomUUID(),path:join(cacheRoot,randomUUID()+".wav")};
  this.current=lease;
  let published=false;
  try{
   const result=await this.deps.send({...request,requestId:lease.workerId,outputPath:lease.path});
   if(this.current!==lease)return {kind:"cancelled"};
   if(result.kind!=="speechAudition"||result.projectId!==request.projectId||result.revision!==request.revision||result.requestId!==lease.workerId||result.path!==lease.path)
    throw Error("试听回执已失效。");
   const actual=await fingerprint(lease.path);
   if(actual.sha256!==result.audio.sha256||actual.byteLength!==result.audio.byteLength)throw Error("试听缓存内容校验失败。");
   if(this.current!==lease)return {kind:"cancelled"};
   lease.url=this.deps.publish(lease.path);published=true;
   return {kind:"speechAudition",projectId:result.projectId,revision:result.revision,requestId:request.requestId,audio:result.audio,url:lease.url};
  }catch(error){
   if(this.current!==lease)return {kind:"cancelled"};
   throw error;
  }finally{
   if(!published){if(this.current===lease)this.current=undefined;await unlink(lease.path).catch((error:NodeJS.ErrnoException)=>{if(error.code!=="ENOENT")throw error;});}
  }
 }
}
