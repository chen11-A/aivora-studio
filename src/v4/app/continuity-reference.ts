import {copyFile,mkdtemp,mkdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename,dirname,join} from "node:path";
import {createHash} from "node:crypto";
import {canonicalJson} from "../core/json";
import {compileTimeline,sourceFrameAtTick} from "../timeline";
import {previewFrame,probeMedia,type MediaTools} from "../media";
import {checkAbort,fingerprint,runMedia,LOCAL_INPUT_OPTIONS} from "../media/process";
import {continuityBasis,isCurrentContinuity,type ContinuityReceipt,type ContinuityStatus} from "./continuity-basis";
import type {Snapshot} from "./contracts";
import {withRegularContinuityFile,readContinuityChunks,verifiedContinuityFile} from "./continuity-files";

type Entry={directory:string;receipt:ContinuityReceipt};
export const continuityReceiptDigest=(receipt:unknown)=>createHash("sha256").update(canonicalJson(receipt)).digest("hex");
async function readManifest(path:string,signal?:AbortSignal):Promise<unknown>{
 return withRegularContinuityFile(path,128*1024,async(file,size)=>{
  const bytes=Buffer.alloc(size);let offset=0;
  await readContinuityChunks(file,size,chunk=>{chunk.copy(bytes,offset);offset+=chunk.length;},signal);
  return JSON.parse(bytes.toString("utf8"));
 },signal);
}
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
 resolveMedia:(id:string)=>string,directory:string,tools:MediaTools,receiptId:string,signal?:AbortSignal):Promise<Entry>{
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
  const receipt:ContinuityReceipt={version:2,receiptId,kind:"adopted-v1-tail-reference",revision:snapshot.revision,basis,source:descriptor,png};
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
  const saved=await readManifest(join(directory,"manifest.json"),signal);
  const matches=canonicalJson(saved)===canonicalJson(receipt)&&await verifiedContinuityFile(join(directory,"tail.png"),receipt.png,signal);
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

/** Open only the explicitly selected fixed manifest and sibling PNG. A hash
 * written inside that directory is not proof; the same project must already
 * own the digest recorded at the actual original export. No media decoder
 * or persistence/registration path is accepted here. */
export async function openContinuityReference(manifestPath:string,shotId:string,current:()=>Snapshot,
 digestFor:(id:string)=>string|undefined,resolveMedia:(id:string)=>string,signal?:AbortSignal):Promise<
 {status:"current"|"historical";referenceId:string;entry:Entry}|{status:"damaged"|"unverified";message:string}>{
 const bad=(message:string)=>({status:"damaged" as const,message}),unknown=(message:string)=>({status:"unverified" as const,message});
 if(basename(manifestPath)!=="manifest.json")return unknown("请选择原尾帧参照目录中的 manifest.json；未读取其他文件。");
 let parsed:unknown;
 try{parsed=await readManifest(manifestPath,signal);}catch(error){checkAbort(signal);if(error instanceof Error&&error.name==="AbortError")throw Error("媒体操作已取消");return bad("尾帧校验记录无法读取或已损坏。");}
 const candidate=parsed as {version?:unknown;receiptId?:unknown}|null;
 if(candidate?.version!==2||typeof candidate.receiptId!=="string"||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(candidate.receiptId))
  return unknown("旧版或未知尾帧校验记录没有本工程可信凭据，无法恢复核对；原导出文件保留。");
 const referenceId=candidate.receiptId;
 let digest:string|undefined;
 try{digest=digestFor(referenceId);}catch{return unknown("本工程的原始尾帧凭据目前无法读取，无法恢复核对。");}
 if(!digest)return unknown("本工程没有此尾帧的原始登记凭据（旧记录、旧备份或其他工程），无法恢复核对。");
 try{if(continuityReceiptDigest(parsed)!==digest)return bad("尾帧记录与本工程登记的原始凭据不一致，未接受修改后的摘要。");}
 catch{return bad("尾帧校验记录内容无效。");}
 // Only now is this exact trusted Worker-created receipt allowed into the UI.
 const receipt=parsed as ContinuityReceipt;
 if(receipt.basis.projectId!==current().project.id||receipt.basis.targetShotId!==shotId)return unknown("所选参照不属于当前工程的这个目标镜头，请在原目标镜头打开。");
 const entry={directory:dirname(manifestPath),receipt};
 const status=await reviewContinuity(entry,current,resolveMedia,signal);
 return status==="damaged"?bad("尾帧图片、记录或前镜原片校验失败。"):{status,referenceId,entry};
}
