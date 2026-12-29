import { mkdtemp,readFile,rm,stat,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { probeMedia,type MediaTools } from "../media";
import { LOCAL_INPUT_OPTIONS,runMedia,checkAbort } from "../media/process";
import { TICKS_PER_SECOND } from "../timeline/time";
import { digest } from "../providers/contracts";

const MAX_BYTES=16*1024*1024;
export const MAX_CLIP_TICKS=15*60*TICKS_PER_SECOND;
export interface ApprovedSpeechAudio{
  readonly sha256:string;
  readonly byteLength:number;
  readonly data:string;
  readonly mimeType:"audio/wav";
  readonly sampleRate:number;
  readonly sampleCount:number;
  readonly channels:number;
  readonly durationTick:number;
}
/** References are minted only after actual decode of the exact bytes. */
const verified=new WeakSet<ApprovedSpeechAudio>();
export function assertApprovedSpeechAudio(audio:ApprovedSpeechAudio):void{
  if(!verified.has(audio))throw new Error("音频尚未通过本次后台真实解码与摘要核验。");
}
export async function readApprovedSpeechAudio(path:string,expectedSha256:string,tools:MediaTools,signal?:AbortSignal):Promise<ApprovedSpeechAudio>{
  checkAbort(signal);
  const info=await stat(path);
  if(!info.isFile()||info.size<44||info.size>MAX_BYTES)throw new Error("仅支持当前短段 WAV 文件，且不超过 16 MiB。");
  const bytes=await readFile(path,{signal});
  if(bytes.length!==info.size||digest(bytes)!==expectedSha256)throw new Error("待识别音频内容已改变。");
  if(bytes.toString("ascii",0,4)!=="RIFF"||bytes.toString("ascii",8,12)!=="WAVE"||bytes.readUInt32LE(4)+8!==bytes.length)throw new Error("待识别文件不是完整 WAV。");
  // Decode an exact private snapshot of the approved bytes, not a path that
  // could have changed between probing and sending.
  const dir=await mkdtemp(join(tmpdir(),"aivora-asr-"));
  try{
    const file=join(dir,"clip.wav");
    await writeFile(file,bytes,{flag:"wx",signal});
    const probe=await probeMedia(file,tools,signal);
    const audio=probe.audio;
    if(probe.kind!=="audio"||probe.container!=="wav"||!audio||audio.startTick!==0||TICKS_PER_SECOND%audio.sampleRate!==0||
      audio.durationTick>MAX_CLIP_TICKS)throw new Error("必须是零起点独立短段 WAV，且采样率可精确映射主时间基。");
    let sampleCount=0;
    await runMedia(tools.ffprobePath,["-v","error",...LOCAL_INPUT_OPTIONS,"-select_streams",String(audio.streamIndex),
      "-show_frames","-show_entries","frame=nb_samples","-of","compact=p=0:nk=0",file],signal,line=>{
      const match=/(?:^|\|)nb_samples=(\d+)(?:\||$)/.exec(line.trim());
      if(!match)return;
      const count=Number(match[1]);
      if(!Number.isSafeInteger(count)||count<=0)throw new Error("解码音频样本数无效。");
      sampleCount+=count;
    });
    // FFprobe frame evidence gives exact decoded sample count; FFmpeg -xerror
    // additionally fails on corrupt packets rather than treating partial decode as success.
    await runMedia(tools.ffmpegPath,["-hide_banner","-v","error","-xerror","-nostdin",...LOCAL_INPUT_OPTIONS,"-i",file,
      "-map",`0:${audio.streamIndex}`,"-vn","-f","null","-"],signal);
    const durationTick=sampleCount*(TICKS_PER_SECOND/audio.sampleRate);
    if(!Number.isSafeInteger(durationTick)||durationTick<=0||durationTick!==audio.durationTick||durationTick>MAX_CLIP_TICKS)throw new Error("WAV 实际解码时长与文件时间信息不符。");
    const result=Object.freeze({sha256:expectedSha256,byteLength:bytes.length,data:bytes.toString("base64"),
      mimeType:"audio/wav" as const,sampleRate:audio.sampleRate,sampleCount,channels:audio.channels,durationTick});
    verified.add(result);
    return result;
  }finally{await rm(dir,{recursive:true,force:true});}
}
