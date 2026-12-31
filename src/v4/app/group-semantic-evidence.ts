import {join} from "node:path";
import {lstat,mkdir,readFile,rm} from "node:fs/promises";
import type {MediaTools} from "../media";
import {probeMedia} from "../media";
import {checkAbort,fingerprint,LOCAL_INPUT_OPTIONS,runMedia,runMediaBuffer} from "../media/process";
import {frameToTick,TICKS_PER_SECOND} from "../timeline";
import {nativeFrameEvidence,nativeFrames,type Native} from "./group-cuts";
import type {Snapshot} from "./contracts";
import {GROUP_SEMANTIC_LIMITS as limits,type GroupSemanticRequest,type SemanticSample,type SemanticSampleSelection} from "./group-semantic-contract";
import {GROUP_CUT_LIMITS as sourceLimits} from "./group-cut-contract";

export function chooseSemanticSamples(native:Native,snapshot:Snapshot,request:GroupSemanticRequest){
 const frameTick=frameToTick(1,snapshot.timeline.frameRate);
 const hasRange=request.startFrame!==undefined||request.endFrame!==undefined;
 if(hasRange&&(!Number.isSafeInteger(request.startFrame)||!Number.isSafeInteger(request.endFrame)||request.startFrame!<0||request.endFrame!<=request.startFrame!||request.endFrame!>Math.floor(native.durationTick/frameTick)))throw Error("请输入合法半开项目源帧范围，或留空分析整段。");
 const low=BigInt(hasRange?request.startFrame!*frameTick:0),high=BigInt(hasRange?request.endFrame!*frameTick:native.durationTick);
 const available=native.pts.map((pts,index)=>({index,tick:(pts-native.pts[0]!)*BigInt(native.base.num)*BigInt(TICKS_PER_SECOND)})).filter(p=>p.tick>=low*BigInt(native.base.den)&&p.tick<high*BigInt(native.base.den)).map(p=>p.index);
 let count=Math.min(limits.samples,available.length);count-=count%2;
 if(count<limits.minSamples)throw Error("所选范围不足4个实际视频帧，无法提供有序动作证据。");
 const indices=Array.from({length:count},(_,i)=>available[Math.floor(i*(available.length-1)/(count-1))]!);
 return {indices,bounds:{first:available[0]!,last:available.at(-1)!}};
}
const localInput=["-hide_banner","-loglevel","error","-nostdin","-xerror","-threads","2","-filter_threads","1","-copyts","-max_pixels",String(sourceLimits.pixels),...LOCAL_INPUT_OPTIONS];
// Small RGB thumbnails rank visual variation only; they are never supplied to the model.
const rankWidth=64,rankHeight=36,rankBytes=rankWidth*rankHeight*3;
const nearDuplicateVariance=4; // standard deviation of two 8-bit intensity levels

function difference(frames:Buffer,first:number,a:number,b:number){
 const x=(a-first)*rankBytes,y=(b-first)*rankBytes;
 let sum=0,squares=0;
 for(let i=0;i<rankBytes;i++){const delta=frames[x+i]!-frames[y+i]!;sum+=delta;squares+=delta*delta;}
 // Remove uniform luminance offsets so a simple brightness pulse isn't
 // preferred over a local visual change. This is not semantic recognition.
 return (squares*rankBytes-sum*sum)/(rankBytes*rankBytes);
}
function selectVisualChanges(frames:Buffer,indices:number[],first:number,last:number,signal:AbortSignal){
 const selected=[...indices],dist=(a:number,b:number)=>difference(frames,first,a,b);
 // Only move a redundant interior point within its own disjoint half-gap
 // neighborhood. Endpoints, sample count, order and broad range are retained.
 for(let k=1;k<indices.length-1;k++){
  checkAbort(signal);
  const previous=indices[k-1]!,base=indices[k]!,next=indices[k+1]!;
  const redundancy=Math.min(dist(base,previous),dist(base,next));
  if(redundancy>nearDuplicateVariance)continue;
  let best=0;
  for(let j=Math.max(first+1,Math.floor((previous+base)/2)+1);j<=Math.min(last-1,Math.floor((base+next)/2));j++){
   // Three consecutive frames must remain novel; independently flickering
   // noise or a lone bright frame is not sufficient to move a sample.
   const novelty=Math.min(dist(j-1,base),dist(j,base),dist(j+1,base),dist(j,previous),dist(j,next));
   if(novelty<Math.max(nearDuplicateVariance,4*redundancy)||Math.max(dist(j,j-1),dist(j,j+1))>=novelty)continue;
   if(novelty>best||(novelty===best&&Math.abs(j-base)<Math.abs(selected[k]!-base))){best=novelty;selected[k]=j;}
  }
 }
 return selected;
}

/** Inspect at most the already admitted source frame budget, verifying all
 * analyzed PTS. Only the original lossless evidence pass creates model frames. */
export async function refineSemanticSamples(captured:string,staging:string,native:Native,selection:ReturnType<typeof chooseSemanticSamples>,tools:MediaTools,signal:AbortSignal){
 const {indices,bounds:{first,last}}=selection,count=last-first+1;
 checkAbort(signal);
 if(count<=limits.samples)return indices;
 if(count>sourceLimits.frames)throw Error("剧情采样超过源帧限制。");
 const path=join(staging,"visual-rank.rgb");
 let index=0,pending=false;
 const filter=`select=between(n\\,${first}\\,${last}),metadata=mode=add:key=aivora.rank:value=1,metadata=mode=print:key=aivora.rank:file=-:direct=1,scale=${rankWidth}:${rankHeight},setsar=1,format=rgb24`;
 try{
  await runMedia(tools.ffmpegPath,[...localInput,"-n","-i",captured,"-map",`0:${native.streamIndex}`,"-an","-sn","-dn","-vf",filter,"-fps_mode","passthrough","-frames:v",String(count),"-c:v","rawvideo","-threads:v","1","-f","rawvideo",path],signal,line=>{
   const header=/^frame:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:/.exec(line);
   if(header){
    if(pending||Number(header[1])!==index||index>=count||native.pts[first+index]!==BigInt(header[2]!))throw Error("剧情变化采样实际PTS与原片不一致。");
    pending=true;
   }else if(line==="aivora.rank=1"&&pending){pending=false;index++;}
   else if(line.trim())throw Error("剧情变化采样返回未知证据。");
  });
  const stat=await lstat(path);
  if(pending||index!==count||!stat.isFile()||stat.size!==count*rankBytes)throw Error("剧情变化采样未完整读取真实原片帧。");
  const data=await readFile(path,{signal});
  if(data.length!==count*rankBytes)throw Error("剧情变化采样字节长度无效。");
  return selectVisualChanges(data,indices,first,last,signal);
 }finally{await rm(path,{force:true});}
}
const imageInput=(pattern:string)=>["-hide_banner","-v","error","-nostdin","-xerror","-threads","2","-filter_threads","1","-protocol_whitelist","file","-format_whitelist","image2","-framerate","2","-start_number","0","-i",pattern];

/** The model sees an even, ordered lossless sample sequence at its declared 2 fps.
 * Original PTS lives separately; adapter time must never be mistaken for source seconds. */
export async function prepareSemanticEvidence(captured:string,staging:string,native:Native,snapshot:Snapshot,indices:number[],tools:MediaTools,signal:AbortSignal){
 const pattern=join(staging,"sample-%03d.png"),clip=join(staging,"ordered-samples.mkv");
 let index=0,pending=false;
 const select=indices.map(n=>`eq(n\\,${n})`).join("+");
 const filter=`select=${select},metadata=mode=add:key=aivora.sample:value=1,metadata=mode=print:key=aivora.sample:file=-:direct=1,scale=${limits.sampleWidth}:${limits.sampleHeight}:force_original_aspect_ratio=decrease,pad=${limits.sampleWidth}:${limits.sampleHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24`;
 await runMedia(tools.ffmpegPath,[...localInput,"-n","-i",captured,"-map",`0:${native.streamIndex}`,"-an","-sn","-dn","-vf",filter,"-fps_mode","passthrough","-start_number","0","-c:v","png","-f","image2",pattern],signal,line=>{
  const header=/^frame:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:/.exec(line);
  if(header){
   if(pending||Number(header[1])!==index||native.pts[indices[index]!]!==BigInt(header[2]!))throw Error("语义采样实际PTS与原片不一致。");
   pending=true;
  }else if(line==="aivora.sample=1"&&pending){pending=false;index++;}
  else if(line.trim())throw Error("语义采样返回未知证据。");
 });
 if(pending||index!==indices.length)throw Error("未完整读取所选原片帧。");
 const samples:SemanticSample[]=[];
 for(let i=0;i<indices.length;i++){
  const path=join(staging,`sample-${String(i).padStart(3,"0")}.png`);
  const data=await fingerprint(path,signal),image=(await probeMedia(path,tools,signal)).image;
  if(!image||image.width!==limits.sampleWidth||image.height!==limits.sampleHeight)throw Error("采样图像尺寸无效。");
  samples.push({id:i,sourceFrame:indices[i]!,...nativeFrameEvidence(native,indices[i]!,snapshot),sha256:data.sha256});
 }
 await runMedia(tools.ffmpegPath,[...imageInput(pattern),"-n","-map","0:v:0","-an","-frames:v",String(indices.length),"-c:v","ffv1","-pix_fmt","bgr0","-r","2",clip],signal);
 const video=await nativeFrames(clip,tools,signal);
 if(video.pts.length!==indices.length||video.rate.num!==2*video.rate.den||video.durationTick!==indices.length*TICKS_PER_SECOND/2)throw Error("模型采样片实际时序无效。");
 const hashes=async(args:string[])=>{
  const rows:string[]=[];
  await runMedia(tools.ffmpegPath,[...args,"-map","0:v:0","-an","-frames:v",String(indices.length),"-pix_fmt","rgb24","-f","framehash","-hash","sha256","-"],signal,line=>{
   if(!line||line.startsWith("#"))return;
   const hash=line.split(",").at(-1)?.trim();
   if(!hash||!/^[a-f0-9]{64}$/.test(hash))throw Error("模型采样实际像素证据无效。");
   rows.push(hash);
  });
  return rows;
 };
 const original=await hashes(imageInput(pattern)),encoded=await hashes([...localInput,"-i",clip]);
 if(original.length!==indices.length||encoded.length!==original.length||encoded.some((h,i)=>h!==original[i]))throw Error("模型采样片未逐帧无损保留真实画面与顺序。");
 return {samples,clip,inputSha256:(await fingerprint(clip,signal)).sha256,pattern};
}
type PreparedEvidence=Awaited<ReturnType<typeof prepareSemanticEvidence>>;
type SamplingResult={evidence:PreparedEvidence;sampleSelection:SemanticSampleSelection};

/** The original verified samples are the inexpensive gate: no extra source
 * decode for distinct adjacent samples. Only a redundant pair merits a scan. */
export async function hasRedundantSemanticEvidence(clip:string,count:number,tools:MediaTools,signal:AbortSignal){
 const size=count*rankBytes;
 const frames=await runMediaBuffer(tools.ffmpegPath,[...localInput,"-i",clip,"-map","0:v:0","-an","-vf",`scale=${rankWidth}:${rankHeight},setsar=1,format=rgb24`,"-fps_mode","passthrough","-frames:v",String(count),"-c:v","rawvideo","-threads:v","1","-f","rawvideo","-"],signal,size);
 if(frames.length!==size)throw Error("既有剧情采样缩略证据不完整。");
 for(let i=1;i<count;i++)if(difference(frames,0,i-1,i)<=nearDuplicateVariance)return true;
 return false;
}

/** Optional refinement uses only the remaining existing non-model time
 * allowance. A verified uniform input is safe if that allowance expires;
 * user cancellation, invalid source PTS or invalid bytes are not fallbacks. */
export async function adaptSemanticEvidence(captured:string,staging:string,native:Native,snapshot:Snapshot,selection:ReturnType<typeof chooseSemanticSamples>,baseline:PreparedEvidence,tools:MediaTools,signal:AbortSignal,remainingMs:number):Promise<SamplingResult>{
 const unchanged=(sampleSelection:SemanticSampleSelection)=>({evidence:baseline,sampleSelection});
 checkAbort(signal);
 if(selection.bounds.last-selection.bounds.first+1<=limits.samples)return unchanged("uniform-short");
 if(remainingMs<=0)return unchanged("uniform-time-limit");
 const deadline=AbortSignal.timeout(Math.ceil(remainingMs)),optional=AbortSignal.any([signal,deadline]);
 const adapted=join(staging,"adapted");let created=false;
 try{
  if(!await hasRedundantSemanticEvidence(baseline.clip,baseline.samples.length,tools,optional))return unchanged("uniform-distinct");
  const indices=await refineSemanticSamples(captured,staging,native,selection,tools,optional);
  if(indices.every((frame,i)=>frame===selection.indices[i]))return unchanged("uniform-no-change");
  await mkdir(adapted);created=true;
  const evidence=await prepareSemanticEvidence(captured,adapted,native,snapshot,indices,tools,optional);
  checkAbort(optional);
  return {evidence,sampleSelection:"visual-change-refined"};
 }catch(error){
  if(created)await rm(adapted,{recursive:true,force:true});
  if(!signal.aborted&&deadline.aborted&&error instanceof Error&&(error.name==="AbortError"||error.message==="媒体操作已取消"))return unchanged("uniform-time-limit");
  throw error;
 }
}

export async function writeSemanticSheet(pattern:string,count:number,path:string,tools:MediaTools,signal:AbortSignal){
 const columns=Math.min(4,count),rows=Math.ceil(count/columns);
 await runMedia(tools.ffmpegPath,[...imageInput(pattern),"-n","-vf",`scale=168:95,tile=${columns}x${rows}:nb_frames=${count}`,"-frames:v","1","-update","1","-c:v","png","-f","image2",path],signal);
 const image=(await probeMedia(path,tools,signal)).image;
 if(!image||image.width!==columns*168||image.height!==rows*95)throw Error("剧情采样画面对照图尺寸无效。");
 return {columns,rows,...await fingerprint(path,signal)};
}
