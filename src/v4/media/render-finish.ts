import {dirname,join} from "node:path";
import {matteFilter,scanMatte} from "./frame-matte";
import {refineFilter} from "./letter-refine";
import {measureLoudness,normalizeMaster} from "./loudness";
import {fingerprint,LOCAL_INPUT_OPTIONS,publishNew,runMedia} from "./process";
import {probeMedia} from "./probe";
import type {MediaTools} from "./types";

type Options={pull:boolean;reveal:boolean;matte:boolean;level:boolean;pullFirst:number;revealFirst:number};
const target={targetLufs:-16,truePeakDb:-2.5,lra:11};

export function masterTrim(lufs:number,samples:number){
  const gain=target.targetLufs-lufs;
  if(!Number.isFinite(gain)||Math.abs(gain)>6||!Number.isSafeInteger(samples)||samples<=0)
    throw Error("响度初校偏差过大，保留原混音。");
  return "aresample=192000,volume="+gain.toFixed(3)+"dB,alimiter=limit=0.745:level=false:attack=5:release=100:latency=1,"+
    "aresample=48000,atrim=end_sample="+samples+",asetpts=N/SR/TB";
}

export async function finishRender(path:string,out:string,frames:number,tools:MediaTools,options:Options,verify:()=>Promise<void>){
  const {pull,reveal,level,matte}=options;
  const choices=[pull,reveal,level,matte];
  if(choices.some(o=>typeof o!=="boolean")||!choices.some(Boolean))throw Error("请选择调整项目。");
  const notes:string[]=[];
  const signal=AbortSignal.timeout(240000);
  await publishNew(out,".mp4",signal,async temp=>{
    await verify();
    const input=await probeMedia(path,tools,signal);
    if(input.video?.frameCount!==frames||input.video.width!==640||input.video.height!==360||
      input.video.frameRate.num!==30*input.video.frameRate.den||!input.audio||input.video.startTick!==0)
      throw Error("本地取信精剪要求 640×360、30 fps，有原声音轨的同版试剪。");
    const args=["-nostdin","-v","error","-n","-filter_complex_threads","1",...LOCAL_INPUT_OPTIONS,"-i",path];
    let audio:string[]=["-map","0:a:0","-c:a","copy"];
    if(level){
      const samples=frames*1600;
      const master=await normalizeMaster(path,join(dirname(temp),"master.wav"),samples,target,tools,signal);
      const levelIn=master.report.normalizedPcm.integratedLufs;
      if(levelIn===null)throw Error("原声无法测量。");
      args.push(...LOCAL_INPUT_OPTIONS,"-i",master.path);
      audio=["-map","1:a:0","-af",masterTrim(levelIn,samples),"-ar","48000","-ac","2","-c:a","aac","-b:a","256k"];
      notes.push("原声 "+master.report.before.integratedLufs+" LUFS");
    }
    if(pull||reveal||matte){
      const runs=matte?await scanMatte(path,tools,signal):[];
      if(matte)notes.push("黑边处理 "+runs.length+" 段，保留原宽");
      const graph=["[0:v]format=yuv420p[matte_in]",matteFilter(runs,360),
        "[matte_out]null[refine_in]",refineFilter(options)].join(";");
      args.push("-filter_complex",graph,"-map","[refine_out]","-fps_mode","passthrough","-c:v","libx264","-crf","12",
        "-preset","veryfast","-pix_fmt","yuv420p","-video_track_timescale","240000");
    }else args.push("-map","0:v:0","-c:v","copy");
    await runMedia(tools.ffmpegPath,[...args,...audio,"-movflags","+faststart",temp],signal);
    const result=await probeMedia(temp,tools,signal);
    if(result.video?.frameCount!==frames||result.video.startTick!==0||!result.audio||
      result.video.frameRate.num!==30*result.video.frameRate.den||Math.abs(result.durationTick-input.durationTick)>8000)
      throw Error("输出音画时钟不一致，未发布。");
    if(level){
      const {integratedLufs:i,truePeakDb:p}=await measureLoudness(temp,target,tools,signal);
      if(i===null||p===null||Math.abs(i-target.targetLufs)>1||p> -1)
        throw Error("输出响度或真峰不合格，未发布。测得 "+i+" LUFS，"+p+" dBTP。");
      notes.push("输出 "+i+" LUFS，"+p+" dBTP");
    }else notes.push("原声直拷");
    await verify();
  });
  return {path:out,sha256:(await fingerprint(out)).sha256,note:notes.join(" · ")};
}
