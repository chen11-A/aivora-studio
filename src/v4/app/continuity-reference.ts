import {copyFile,mkdtemp,mkdir,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {canonicalJson} from "../core/json";
import {compileTimeline,sourceFrameAtTick} from "../timeline";
import {previewFrame,probeMedia,type MediaTools} from "../media";
import {checkAbort,fingerprint,runMedia,LOCAL_INPUT_OPTIONS} from "../media/process";
import {continuityBasis,isCurrentContinuity,type ContinuityReceipt,type ContinuityStatus} from "./continuity-basis";
import type {Snapshot} from "./contracts";

type Entry={directory:string;receipt:ContinuityReceipt};
const sourceMatches=async(path:string,expected:{sha256:string;byteLength:number},signal?:AbortSignal)=>{
 const actual=await fingerprint(path,signal);
 return actual.sha256===expected.sha256&&actual.byteLength===expected.byteLength;
};
async function sourceDescriptor(path:string,sourceTick:number,tools:MediaTools,signal?:AbortSignal){
 const probe=await probeMedia(path,tools,signal),video=probe.video;
 if(!video)throw Error("前镜不是可验证的 CFR 视频。");
 const index=sourceFrameAtTick(sourceTick,video.frameRate);
 const stream=String(video.streamIndex);
 const meta=JSON.parse(await runMedia(tools.ffprobePath,["-v","error",...LOCAL_INPUT_OPTIONS,"-select_streams",stream,"-show_entries","stream=time_base","-of","json",path],signal));
 const timeBase=meta.streams?.[0]?.time_base;
 if(typeof timeBase!=="string"||!/^\d+\/[1-9]\d*$/.test(timeBase))throw Error("前镜缺少实际帧时间基。");
 let count=0,pts:string|undefined,firstPts:string|undefined;
 await runMedia(tools.ffprobePath,["-v","error",...LOCAL_INPUT_OPTIONS,"-select_streams",stream,"-show_frames","-show_entries","frame=best_effort_timestamp","-of","compact=p=0:nk=0",path],signal,line=>{
  const match=/(?:^|\|)best_effort_timestamp=([^|\r]+)/.exec(line);
  if(!match)return;
  if(!/^-?\d+$/.test(match[1]!))throw Error("前镜缺少实际帧时间戳。");
  firstPts??=match[1];if(count++===index)pts=match[1];
 });
 if(count!==video.frameCount||pts===undefined||firstPts===undefined)throw Error("前镜实际解码帧与参照索引不一致。");
 return {index,pts,firstPts,timeBase};
}
/** Persist a reviewable local picture and byte receipt, not a model input or a project asset. */
export async function saveContinuityReference(snapshot:Snapshot,current:()=>Snapshot,shotId:string,
 resolveMedia:(id:string)=>string,directory:string,tools:MediaTools,signal?:AbortSignal):Promise<Entry>{
 const basis=continuityBasis(snapshot,shotId),source=resolveMedia(basis.previous.assetId);
 const temporary=await mkdtemp(join(tmpdir(),"aivora-continuity-"));
 let created=false;
 try{
  if(!await sourceMatches(source,basis.previous,signal))throw Error("前镜原片摘要已变化。");
  const copied=join(temporary,"source.media");await copyFile(source,copied);
  if(!await sourceMatches(copied,basis.previous,signal))throw Error("前镜复制件摘要不一致。");
  const descriptor=await sourceDescriptor(copied,basis.sourceTick,tools,signal);
  await mkdir(directory);created=true;
  const path=join(directory,"tail.png");
  // Exactly the programme's V1 base frame decoder/geometry, with no subtitles or V2.
  await previewFrame(compileTimeline(snapshot.timeline),basis.displayFrame,id=>{
   if(id!==basis.previous.assetId)throw Error("末帧引用其他素材。");return copied;
  },path,tools,signal);
  const png={fileName:"tail.png" as const,...await fingerprint(path,signal)};
  if(!await sourceMatches(source,basis.previous,signal)||!isCurrentContinuity(current(),basis))throw Error("保存期间前镜实际关联已变化。");
  const receipt:ContinuityReceipt={version:1,kind:"adopted-v1-tail-reference",revision:snapshot.revision,basis,source:descriptor,png};
  await writeFile(join(directory,"manifest.json"),JSON.stringify(receipt,null,2)+"\n",{flag:"wx",signal});
  return {directory,receipt};
 }catch(error){if(created)await rm(directory,{recursive:true,force:true});throw error;}
 finally{await rm(temporary,{recursive:true,force:true});}
}
export async function reviewContinuity(entry:Entry,current:()=>Snapshot,resolveMedia:(id:string)=>string,signal?:AbortSignal):Promise<ContinuityStatus>{
 const {receipt,directory}=entry;
 const damaged=(error:unknown):"damaged"=>{
  checkAbort(signal);
  if(error instanceof Error&&error.name==="AbortError")throw Error("媒体操作已取消");
  return "damaged";
 };
 checkAbort(signal);
 try{
  const saved=JSON.parse(await readFile(join(directory,"manifest.json"),{signal,encoding:"utf8"}));
  const matches=canonicalJson(saved)===canonicalJson(receipt)&&await sourceMatches(join(directory,"tail.png"),receipt.png,signal);
  checkAbort(signal);
  if(!matches)return "damaged";
 }catch(error){return damaged(error);}
 if(!isCurrentContinuity(current(),receipt.basis)){checkAbort(signal);return "historical";}
 try{
  const matches=await sourceMatches(resolveMedia(receipt.basis.previous.assetId),receipt.basis.previous,signal);
  checkAbort(signal);
  if(!matches)return "damaged";
 }catch(error){return damaged(error);}
 checkAbort(signal);
 return isCurrentContinuity(current(),receipt.basis)?"current":"historical";
}
