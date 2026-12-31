import {constants} from "node:fs";
import {copyFile,lstat,mkdtemp,rm,unlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {ProjectRepository} from "../core";
import {probeMedia,type MediaTools} from "../media";
import {checkAbort,fingerprint,LOCAL_INPUT_OPTIONS,publishNew,runMedia} from "../media/process";
import {frameToTick,sourceFrameAtTick,TICKS_PER_SECOND,type TimelineDocument} from "../timeline";
import {GROUP_CUT_LIMITS as limits,type CutCandidate,type GroupCutRequest,type GroupCutResult,type GroupCutReview,type ReleaseGroupCuts} from "./group-cut-contract";
import type {Snapshot} from "./contracts";
import {groupShotOptions} from "./shot-group";

type Repo=ProjectRepository<TimelineDocument>;
type Job=GroupCutRequest&{outputPath:string};
const threshold=10;
const matches=(request:GroupCutRequest,snapshot:Snapshot)=>request.projectId===snapshot.project.id&&request.revision===snapshot.revision&&!!request.episodeId&&request.episodeId===snapshot.production.activeEpisodeId;
const tooLarge=()=>Error("切点候选仅分析不超过60秒、3600帧、256MiB及约4K像素数量的已导入视频；更长原片仍可手动登记。");
const localArgs=["-hide_banner","-v","error","-nostdin","-xerror","-threads","2","-max_pixels",String(limits.pixels),"-filter_threads","1","-copyts",...LOCAL_INPUT_OPTIONS];

/** Verify actual native frame PTS before reading visual scores; never round a boundary. */
export async function nativeFrames(path:string,tools:MediaTools,signal:AbortSignal){
 const info=JSON.parse(await runMedia(tools.ffprobePath,["-v","error","-threads","2","-max_pixels",String(limits.pixels),...LOCAL_INPUT_OPTIONS,"-show_streams","-of","json",path],signal)) as {streams:{index:number;codec_type:string;time_base:string;r_frame_rate:string;width:number;height:number;disposition?:{attached_pic?:number}}[]};
 const stream=info.streams.find(v=>v.codec_type==="video"&&!v.disposition?.attached_pic);
 const rational=(value:string)=>{
  const [num=0,den=0]=value.split("/").map(Number);
  if(!/^\d+\/\d+$/.test(value)||!Number.isSafeInteger(num)||!Number.isSafeInteger(den)||num<=0||den<=0)throw Error("原片缺少精确时间基。");
  return {num,den};
 };
 if(!stream)throw Error("所选素材没有实际视频流。");
 if(!Number.isSafeInteger(stream.width*stream.height)||stream.width*stream.height>limits.pixels||stream.width<=0||stream.height<=0)throw tooLarge();
 const base=rational(stream.time_base),rate=rational(stream.r_frame_rate);
 const pts:bigint[]=[];
 const frameTick=frameToTick(1,rate);
 const step=BigInt(rate.den)*BigInt(base.den),divisor=BigInt(rate.num)*BigInt(base.num);
 await runMedia(tools.ffprobePath,["-v","error","-threads","2","-max_pixels",String(limits.pixels),...LOCAL_INPUT_OPTIONS,"-select_streams",String(stream.index),"-show_frames","-show_entries","frame=best_effort_timestamp,width,height","-of","compact=p=0:nk=0",path],signal,line=>{
  const row=/(?:^|\|)best_effort_timestamp=([^|]+)/.exec(line);
  if(!row)return;
  const width=Number(/(?:^|\|)width=(\d+)/.exec(line)?.[1]),height=Number(/(?:^|\|)height=(\d+)/.exec(line)?.[1]);
  if(!Number.isSafeInteger(width*height)||width<=0||height<=0||width*height>limits.pixels)throw tooLarge();
  if(!/^-?\d+$/.test(row[1]!))throw Error("实际帧缺少整数 PTS。");
  const value=BigInt(row[1]!);
  if(pts.length>=limits.frames||(pts.length+1)*frameTick>limits.durationSeconds*TICKS_PER_SECOND)throw tooLarge();
  if(pts.length){
   const delta=(value-pts[0]!)*divisor-BigInt(pts.length)*step;
   if(value<=pts[pts.length-1]!||(step%divisor===0n?delta!==0n:delta<=-divisor||delta>=divisor))throw Error("原片不是连续 CFR；先明确导入已验证的 CFR 工作副本。");
  }
  pts.push(value);
 });
 if(!pts.length)throw Error("原片没有可核实的解码帧。");
 return {streamIndex:stream.index,base,rate,pts,durationTick:pts.length*frameTick};
}
export type Native=Awaited<ReturnType<typeof nativeFrames>>;
async function scores(path:string,native:Native,tools:MediaTools,signal:AbortSignal){
 const found:{sourceFrame:number;score:number}[]=[];
 let pending=false,index=0;
 await runMedia(tools.ffmpegPath,[...localArgs,"-i",path,"-map",`0:${native.streamIndex}`,"-an","-sn","-dn","-vf",`scdet=threshold=${threshold}:sc_pass=0,metadata=mode=print:key=lavfi.scd.score:file=-:direct=1`,"-fps_mode","passthrough","-f","null","-"],signal,line=>{
  const header=/^frame:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:/.exec(line);
  if(header){
   if(pending||Number(header[1])!==index||native.pts[index]!==BigInt(header[2]!))throw Error("切点分析解码帧与实际原片 PTS 不一致。");
   pending=true;return;
  }
  const score=/^lavfi\.scd\.score=(\d+(?:\.\d+)?)$/.exec(line);
  if(score){
   const value=Number(score[1]);
   if(!pending||!Number.isFinite(value)||value<0||value>100)throw Error("切点分数无法核实。");
   if(index>0&&value>=threshold)found.push({sourceFrame:index,score:value});
   pending=false;index++;
  }else if(line.trim())throw Error("切点分析返回未知帧证据。");
 });
 if(pending||index!==native.pts.length)throw Error("切点分析没有完整覆盖原片解码帧。");
 return found;
}
function candidates(found:Awaited<ReturnType<typeof scores>>,native:Native,snapshot:Snapshot){
 const chosen=found.slice().sort((a,b)=>b.score-a.score||a.sourceFrame-b.sourceFrame).slice(0,limits.candidates).sort((a,b)=>a.sourceFrame-b.sourceFrame);
 const tileFrames=[...new Set(chosen.flatMap(c=>[c.sourceFrame-1,c.sourceFrame]))].sort((a,b)=>a-b);
 const result:CutCandidate[]=chosen.map(c=>({...c,...nativeFrameEvidence(native,c.sourceFrame,snapshot),beforeTile:tileFrames.indexOf(c.sourceFrame-1),afterTile:tileFrames.indexOf(c.sourceFrame)}));
 return {result,tileFrames};
}
/** PTS and project grid correspondence are independent of the analysis method. */
export function nativeFrameEvidence(native:Native,sourceFrame:number,snapshot:Snapshot){
 const projectTick=BigInt(frameToTick(1,snapshot.timeline.frameRate));
 const pts=native.pts[sourceFrame]!,num=(pts-native.pts[0]!)*BigInt(native.base.num)*BigInt(TICKS_PER_SECOND),den=BigInt(native.base.den);
 const frame=num%(den*projectTick)===0n?Number(num/(den*projectTick)):null;
 const projectFrame=frame!==null&&sourceFrameAtTick(frame*Number(projectTick),native.rate)===sourceFrame?frame:null;
 return {nativePts:String(pts),relativeTickNumerator:String(num),relativeTickDenominator:String(den),projectFrame};
}
export async function captureGroupVideo(repo:Repo,asset:Snapshot["assets"][number],staging:string,tools:MediaTools,signal:AbortSignal){
 const source=repo.resolveAssetPath(asset.id),info=await lstat(source);
 if(!info.isFile()||info.size!==asset.byteLength||info.size>limits.bytes)throw Error("原片实际文件已改变。");
 const captured=join(staging,"source.media");
 await copyFile(source,captured,constants.COPYFILE_EXCL);
 const verified=await fingerprint(captured,signal);
 if(verified.sha256!==asset.sha256||verified.byteLength!==asset.byteLength)throw Error("原片实际内容已改变。");
 const native=await nativeFrames(captured,tools,signal);
 if(native.durationTick!==asset.durationTick)throw Error("原片实际时长已改变。");
 const verifyLive=async()=>{const live=await fingerprint(source,signal);if(live.sha256!==asset.sha256||live.byteLength!==asset.byteLength)throw Error("原片实际内容已改变。");};
 return {captured,native,verifyLive};
}

/** Fit the original display aspect (including non-square pixels) before making
 * the evidence raster square-pixel. Keeping the coded aspect then clearing SAR
 * would distort anamorphic originals in both evidence and the model input. */
export function evidenceFitFilter(width:number,height:number){
 return `scale=w='max(1,round(min(${width},${height}*dar)))':h='max(1,round(min(${height},${width}/dar)))',pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24`;
}

async function writeSheet(path:string,output:string,native:Native,tileFrames:number[],tools:MediaTools,signal:AbortSignal){
 const columns=Math.min(4,tileFrames.length),rows=Math.ceil(tileFrames.length/columns);
 const select=tileFrames.map(n=>`eq(n\\,${n})`).join("+");
 // Print selected decoded frame PTS before tiling. This proves the sheet
 // contains the exact adjacent frames and allows overlapping pairs to share tiles.
 const filter=`select=${select},metadata=mode=add:key=aivora.selected:value=1,metadata=mode=print:key=aivora.selected:file=-:direct=1,${evidenceFitFilter(160,90)},tile=${columns}x${rows}:nb_frames=${tileFrames.length}`;
 let index=0,pending=false;
 await runMedia(tools.ffmpegPath,[...localArgs,"-n","-i",path,"-map",`0:${native.streamIndex}`,"-an","-sn","-dn","-vf",filter,"-frames:v","1","-update","1","-c:v","png","-f","image2",output],signal,line=>{
  const header=/^frame:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:/.exec(line);
  if(header){
   if(pending||Number(header[1])!==index||native.pts[tileFrames[index]!]!==BigInt(header[2]!))throw Error("相邻证据帧与原片 PTS 不一致。");
   pending=true;
  }else if(line==="aivora.selected=1"&&pending){index++;pending=false;}
  else if(line.trim())throw Error("相邻画面证据不能核实。");
 });
 if(pending||index!==tileFrames.length)throw Error("相邻画面证据不完整。");
 const image=(await probeMedia(output,tools,signal)).image;
 if(!image||image.width!==columns*160||image.height!==rows*90)throw Error("相邻画面对照图尺寸不一致。");
 return {columns,rows,tileFrames,...await fingerprint(output,signal)};
}

/** One bounded read-only job. Its result has no authority to register or adopt takes. */
export class GroupCutSession{
 private active?:{scope:GroupCutRequest;controller:AbortController};
 cancel(request?:ReleaseGroupCuts){
  if(this.active&&(!request||(request.requestId===this.active.scope.requestId&&request.projectId===this.active.scope.projectId&&request.revision===this.active.scope.revision))){
   const active=this.active;this.active=undefined;active.controller.abort();
  }
 }
 invalidate(snapshot:Snapshot){if(this.active&&!matches(this.active.scope,snapshot))this.cancel();}
 async run(repo:Repo,request:Job,tools:MediaTools):Promise<GroupCutResult&{path?:string}>{
  const snapshot=repo.snapshot();
  if(!matches(request,snapshot))throw Error("工程或当前分集已变化，请刷新后重试。");
  if(groupShotOptions(snapshot).length<2)throw Error("请先确认当前分集至少两个导演镜头。");
  const asset=snapshot.assets.find(a=>a.id===request.assetId&&a.kind==="video");
  if(!asset?.durationTick)throw Error("请选择已导入并实测时长的原片。");
  if(asset.byteLength>limits.bytes||asset.durationTick>limits.durationSeconds*TICKS_PER_SECOND)throw tooLarge();
  this.cancel();
  const controller=new AbortController(),job={controller,scope:request},signal=AbortSignal.any([controller.signal,AbortSignal.timeout(90_000)]);
  this.active=job;
  let staging:string|undefined,published=false;
  const assertCurrent=()=>{checkAbort(signal);if(this.active!==job||!matches(request,repo.snapshot()))throw Error("切点候选已失效。");};
  try{
   staging=await mkdtemp(join(tmpdir(),"aivora-group-cut-"));
   const {captured,native,verifyLive:verifySource}=await captureGroupVideo(repo,asset,staging,tools,signal);
   const found=await scores(captured,native,tools,signal);
   const {result,tileFrames}=candidates(found,native,snapshot);
   const version=(await runMedia(tools.ffmpegPath,["-version"],signal)).split("\n")[0]!;
   const review:GroupCutReview={assetId:asset.id,sourceSha256:asset.sha256,sourceByteLength:asset.byteLength,nativeFrameCount:native.pts.length,nativeTimeBase:native.base,firstPts:String(native.pts[0]),method:"ffmpeg-scdet",version,threshold,totalCandidates:found.length,candidates:result};
   const verifyLive=async()=>{await verifySource();assertCurrent();};
   if(tileFrames.length){
    await publishNew(request.outputPath,".png",signal,async temporary=>{review.sheet=await writeSheet(captured,temporary,native,tileFrames,tools,signal);await verifyLive();});
    published=true;
   }else await verifyLive();
   assertCurrent();
   // Deliberately construct the receipt: never return a renderer-supplied path.
   return {kind:"groupCuts",projectId:snapshot.project.id,revision:snapshot.revision,episodeId:request.episodeId,assetId:asset.id,requestId:request.requestId,review,...(published?{path:request.outputPath}:{})};
  }catch(error){if(published)await unlink(request.outputPath);throw error;}
  finally{if(this.active===job)this.active=undefined;if(staging)await rm(staging,{recursive:true,force:true});}
 }
}
