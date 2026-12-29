import {readFile,writeFile,mkdtemp,rm,rename,unlink} from "node:fs/promises";
import {basename,isAbsolute,join} from "node:path";
import {randomUUID} from "node:crypto";
import {runMedia} from "../media/process";
import {probeMedia} from "../media";
import {measureLoudness} from "../media/loudness";
import type {MediaDoctorResult,MediaToolPaths} from "./media-settings-contract";

function validPath(value:string,name:"ffmpeg"|"ffprobe"):boolean{
 return isAbsolute(value)&&[name,name+".exe"].includes(basename(value).toLowerCase());
}
export async function loadMediaSettings(path:string):Promise<MediaToolPaths|undefined>{
 try{const value=JSON.parse(await readFile(path,"utf8")) as Partial<MediaToolPaths>;if(typeof value.ffmpegPath!=="string"||typeof value.ffprobePath!=="string"||!validPath(value.ffmpegPath,"ffmpeg")||!validPath(value.ffprobePath,"ffprobe"))throw new Error("本地媒体工具配置无效");return {ffmpegPath:value.ffmpegPath,ffprobePath:value.ffprobePath};}
 catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw error;}
}
export async function storeMediaSettings(path:string,paths:MediaToolPaths):Promise<void>{
 if(!validPath(paths.ffmpegPath,"ffmpeg")||!validPath(paths.ffprobePath,"ffprobe"))throw new Error("请选择本机 ffmpeg 和 ffprobe 可执行文件。");
 const temporary=path+"."+randomUUID()+".tmp";
 try{await writeFile(temporary,JSON.stringify(paths),{flag:"wx",mode:0o600});await rename(temporary,path);}finally{await unlink(temporary).catch(()=>{});}
}
export async function resetMediaSettings(path:string):Promise<void>{await unlink(path).catch(error=>{if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;});}

/** No network or download. Real subprocess probe + tiny local H.264/AAC asset and loudness measurement. */
export async function checkMediaTools(paths:MediaToolPaths,workingRoot:string):Promise<MediaDoctorResult>{
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),20000);
 let temp:string|undefined;
 const result:MediaDoctorResult={paths,status:"unavailable",versions:{},checks:[],message:"本地媒体工具尚未验证。"};
 try{
  const ffmpeg=await runMedia(paths.ffmpegPath,["-version"],controller.signal);
  result.versions.ffmpeg=ffmpeg.split(/\r?\n/)[0];result.checks.push({name:"FFmpeg 版本",passed:/^ffmpeg version/i.test(result.versions.ffmpeg??"")});
  const ffprobe=await runMedia(paths.ffprobePath,["-version"],controller.signal);
  result.versions.ffprobe=ffprobe.split(/\r?\n/)[0];result.checks.push({name:"FFprobe 版本",passed:/^ffprobe version/i.test(result.versions.ffprobe??"")});
  const filters=await runMedia(paths.ffmpegPath,["-hide_banner","-filters"],controller.signal);
  for(const name of ["overlay","blend","subtitles"])result.checks.push({name:"滤镜 "+name,passed:new RegExp(`\\s${name}\\s`).test(filters)});
  temp=await mkdtemp(join(workingRoot,"media-check-"));const output=join(temp,"synthetic.mp4");
  await runMedia(paths.ffmpegPath,["-v","error","-nostdin","-n","-f","lavfi","-i","color=blue:s=32x32:r=30:d=0.6","-f","lavfi","-i","sine=frequency=800:sample_rate=48000:duration=0.6","-t","0.6","-c:v","libx264","-threads","1","-pix_fmt","yuv420p","-c:a","aac",output],controller.signal);
  const probe=await probeMedia(output,paths,controller.signal);
  result.checks.push({name:"实际 H.264/AAC 编码及解码帧检测",passed:probe.video?.frameCount===18&&!!probe.audio});
  let volumeReady=false;
  if(/\sloudnorm\s/.test(filters)){
   try{
    const measured=await measureLoudness(output,{targetLufs:-16,truePeakDb:-1.5,lra:11},paths,controller.signal);
    volumeReady=Number.isFinite(measured.integratedLufs)&&Number.isFinite(measured.truePeakDb)&&Number.isFinite(measured.lra);
   }catch { /* Missing or unusable audio filters must not mark this path ready. */ }
  }
  result.checks.push({name:"自动调整音量（实际响度测量）",passed:volumeReady});
  result.status=result.checks.every(item=>item.passed)?"ready":"unavailable";
  result.message=result.status==="ready"?"本地媒体工具实测可用（基础编码、探测和所需滤镜）":!volumeReady?"这套媒体工具不能自动调整音量，请换用完整的 FFmpeg。":"本地媒体工具缺少所需媒体能力。";
 }catch(error){result.message=(error as NodeJS.ErrnoException).code==="ENOENT"?"未找到本地媒体工具，请安装或选择 FFmpeg 和 FFprobe。":"本地媒体工具检查未通过："+(error instanceof Error?error.message:String(error));}
 finally{clearTimeout(timer);if(temp)await rm(temp,{recursive:true,force:true});}
 return result;
}
