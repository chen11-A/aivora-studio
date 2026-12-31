import {lstat,statfs} from "node:fs/promises";
import {dirname} from "node:path";
import type {ProjectAsset} from "../core";
import {exportOtioPackage,type OtioOptions} from "../delivery";
import {exportMultiNleHandoffPackage} from "../delivery/nle-handoff";
import {exportKdenliveExactAvStemPackage,exportKdenliveExactVideoPackage} from "../delivery/kdenlive-exact";
import type {MediaRenderOptions,MediaTools,ResolveMedia} from "../media";
import {checkAbort} from "../media/process";
import type {RenderPlan} from "../timeline";
import type {HandoffFormat,HandoffPayload} from "./contracts";

type Input={format:HandoffFormat;plan:RenderPlan;resolveMedia:ResolveMedia;outputPath:string;tools:MediaTools;
  options:OtioOptions;renderOptions?:MediaRenderOptions;assets:readonly ProjectAsset[];signal:AbortSignal};

/** Only a proven lower bound: staged unique originals and full-length float
 * PCM payload per independent track. Lossless picture proxy size is unknown. */
async function checkCompatibleSpace(input:Input):Promise<void>{
 const ids=new Set([...input.plan.videoSpans,...input.plan.audioSpans].map(span=>span.assetId));
 const unique=new Map<string,number>();
 for(const id of ids){
  const asset=input.assets.find(a=>a.id===id);
  if(!asset)throw new Error("交付素材引用不存在。");
  unique.set(asset.sha256,asset.byteLength);
 }
 let minimum=0n;
 for(const bytes of unique.values())minimum+=BigInt(bytes);
 const tracks=new Set(input.plan.audioSpans.map(span=>span.trackId)).size;
 minimum+=BigInt(input.plan.totalAudioSamples48k)*8n*BigInt(tracks);
 const fs=await statfs(dirname(input.outputPath),{bigint:true});
 const available=fs.bavail*fs.bsize;
 if(available<minimum)throw new Error(`兼容包磁盘可用空间不足：原素材与整轨声音至少需要 ${minimum} 字节（尚未计算无损画面代理），请选择空间充足的目录。`);
}

export async function exportHandoff(input:Input):Promise<HandoffPayload|undefined>{
 const {format,plan,resolveMedia,outputPath,tools,options,renderOptions,signal}=input;
 try{
  checkAbort(signal);
  if(format==="otio")return {format,result:await exportOtioPackage(plan,resolveMedia,outputPath,tools,options,signal)};
  if(format==="fcpxml"||format==="premiere"||format==="jianying"||format==="all"){
   const result=await exportMultiNleHandoffPackage(plan,resolveMedia,outputPath,tools,{...options,format,renderOptions},signal);
   return {format,result};
  }
  if(format!=="kdenlive")throw new Error("未知的可编辑交付格式。");
  await checkCompatibleSpace(input);
  const result=plan.audioSpans.length
   ?await exportKdenliveExactAvStemPackage(plan,resolveMedia,outputPath,tools,options,signal)
   :await exportKdenliveExactVideoPackage(plan,resolveMedia,outputPath,tools,options,signal);
  return {format,result};
 }catch(error){
  if(!signal.aborted)throw error;
  // A cancellation acknowledgement alone is not completion. The exporters
  // own cleanup; never delete an existing directory or report it clean falsely.
  try{await lstat(outputPath);}
  catch(e){if((e as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw e;}
  throw new Error("已请求取消，但本次输出目录仍存在，请检查："+outputPath);
 }
}
