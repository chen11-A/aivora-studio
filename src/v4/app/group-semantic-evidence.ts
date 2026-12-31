import {join} from "node:path";
import type {MediaTools} from "../media";
import {probeMedia} from "../media";
import {fingerprint,LOCAL_INPUT_OPTIONS,runMedia} from "../media/process";
import {frameToTick,TICKS_PER_SECOND} from "../timeline";
import {nativeFrameEvidence,nativeFrames,type Native} from "./group-cuts";
import type {Snapshot} from "./contracts";
import {GROUP_SEMANTIC_LIMITS as limits,type GroupSemanticRequest,type SemanticSample} from "./group-semantic-contract";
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
export async function writeSemanticSheet(pattern:string,count:number,path:string,tools:MediaTools,signal:AbortSignal){
 const columns=Math.min(4,count),rows=Math.ceil(count/columns);
 await runMedia(tools.ffmpegPath,[...imageInput(pattern),"-n","-vf",`scale=168:95,tile=${columns}x${rows}:nb_frames=${count}`,"-frames:v","1","-update","1","-c:v","png","-f","image2",path],signal);
 const image=(await probeMedia(path,tools,signal)).image;
 if(!image||image.width!==columns*168||image.height!==rows*95)throw Error("剧情采样画面对照图尺寸无效。");
 return {columns,rows,...await fingerprint(path,signal)};
}
