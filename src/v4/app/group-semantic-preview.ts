import {randomUUID} from "node:crypto";
import {join} from "node:path";
import {unlink} from "node:fs/promises";
import {fingerprint} from "../media/process";
import type {DesktopResponse,WorkerRequest,WorkerResponse} from "./contracts";
import {GROUP_SEMANTIC_LIMITS as limits,type GroupSemanticRequest,type ReleaseGroupSemantic} from "./group-semantic-contract";

type Lease={request:GroupSemanticRequest;workerId:string;path:string;dispatched:boolean;url?:string};
type Dependencies={chooseModel():Promise<string|undefined>;send(request:WorkerRequest):Promise<WorkerResponse>;cancel(request:ReleaseGroupSemantic):Promise<unknown>|undefined;publish(path:string):string;revoke(url:string):void};
const same=(a:readonly string[],b:readonly string[])=>a.length===b.length&&a.every((x,i)=>x===b[i]);

/** The model directory is chosen through a trusted native dialog, never forwarded from renderer. */
export class GroupSemanticPreviewSession{
 private current?:Lease;
 constructor(private readonly deps:Dependencies){}
 release(request?:ReleaseGroupSemantic){
  const old=this.current;
  if(!old||(request&&(request.requestId!==old.request.requestId||request.projectId!==old.request.projectId||request.revision!==old.request.revision)))return;
  this.current=undefined;
  if(old.url)this.deps.revoke(old.url);
  else if(old.dispatched)void this.deps.cancel({kind:"releaseGroupSemantic",requestId:old.workerId,projectId:old.request.projectId,revision:old.request.revision})?.catch(()=>{});
 }
 async prepare(request:GroupSemanticRequest,cacheRoot:string):Promise<DesktopResponse>{
  this.release();
  const lease:Lease={request,workerId:randomUUID(),path:join(cacheRoot,randomUUID()+".png"),dispatched:false};this.current=lease;
  let published=false;
  try{
   if(!Array.isArray(request.shotIds)||request.shotIds.length<2||request.shotIds.length>limits.shots||new Set(request.shotIds).size!==request.shotIds.length||request.shotIds.some(id=>typeof id!=="string"))throw Error("请选择当前导演镜头。");
   if(request.requireVulkan!==undefined&&request.requireVulkan!==true)throw Error("未知的本地剧情模型后端。");
   const modelDirectory=await this.deps.chooseModel();
   if(this.current!==lease||!modelDirectory)return {kind:"cancelled"};
   const {projectId,revision,episodeId,assetId,startFrame,endFrame,requireVulkan}=request,shotIds=[...request.shotIds];
   lease.dispatched=true;
   const result=await this.deps.send({kind:"groupSemantic",projectId,revision,episodeId,assetId,startFrame,endFrame,requireVulkan,shotIds,requestId:lease.workerId,outputPath:lease.path,modelDirectory});
   if(this.current!==lease)return {kind:"cancelled"};
   if(result.kind!=="groupSemantic"||result.projectId!==projectId||result.revision!==revision||result.episodeId!==episodeId||result.assetId!==assetId||result.startFrame!==startFrame||result.endFrame!==endFrame||result.requireVulkan!==requireVulkan||!same(result.shotIds,shotIds)||result.review.assetId!==assetId||result.requestId!==lease.workerId||result.path!==lease.path)throw Error("剧情匹配证据回执已失效。");
   const actual=await fingerprint(lease.path);
   if(actual.sha256!==result.review.sheet.sha256||actual.byteLength!==result.review.sheet.byteLength)throw Error("剧情采样证据实际内容校验失败。");
   if(this.current!==lease)return {kind:"cancelled"};
   lease.url=this.deps.publish(lease.path);published=true;
   return {kind:"groupSemantic",projectId,revision,episodeId,assetId,startFrame,endFrame,requireVulkan,shotIds,requestId:request.requestId,review:result.review,url:lease.url};
  }catch(error){if(this.current!==lease)return {kind:"cancelled"};throw error;}
  finally{if(!published){if(this.current===lease)this.current=undefined;await unlink(lease.path).catch((error:NodeJS.ErrnoException)=>{if(error.code!=="ENOENT")throw error;});}}
 }
}
