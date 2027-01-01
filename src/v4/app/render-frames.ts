import {createHash} from "node:crypto";
import {LOCAL_INPUT_OPTIONS,runMediaBuffer} from "../media/process";
import type {MediaTools} from "../media";
import type {TrialWindow} from "./letter-output";
import type {VideoRenderSpan} from "../timeline";

// Only coordinates on the final rendered clock. Do not substitute source
// media, rehearsal drawings or the currently adopted take for these frames.
export function renderedPoints(w:TrialWindow,spans:readonly VideoRenderSpan[]){
  const {first,rate,mapping:m}=w;
  const n=spans.findIndex(s=>s.clipId===m.clipId);
  const a=spans[n], next=spans[n+1];
  if(!a||!next||a.outputStartFrame!==first||a.outputFrames!==m.outputFrames||
    !next.shotId||!a.shotId||!first||!m.outputStart)throw Error("请核对目标镜与相邻镜头。");
  const reveal=spans.slice(n+2).find(s=>s.shotId!==next.shotId);
  if(!reveal||!reveal.shotId)throw Error("未找到读信后的人物反应镜头。");
  const r=reveal.outputStartFrame, fps=rate.num/rate.den;
  const prev=spans.slice(0,n).filter((s,i)=>s.shotId!==spans[i+1]?.shotId).at(-4);
  const at=(sec:number)=>Math.round(sec*fps);
  const frames=[...(prev?[prev.outputStartFrame+prev.outputFrames-1]:[]),first-1,first,
    first+Math.floor(m.outputStart*.45),first+Math.floor(m.outputStart*.77),first+m.outputStart-1,
    first+Math.min(m.outputStart+at(.17),m.outputStable-1),first+m.outputStable,
    r-1,r,r+at(.93),r+at(2.17)];
  if(frames.some((v,i)=>!Number.isSafeInteger(v)||v<0||v>=w.total||i>0&&v<=frames[i-1]!))
    throw Error("成片帧段不足，无法复审。");
  return {frames,revealFirst:r,pullFirst:first};
}

export async function readRenderFrames(path:string,points:number[],tools:MediaTools){
  if(!points.length||points.length>12||points.some(f=>!Number.isSafeInteger(f)||f<0))throw Error("检查帧范围无效。");
  const data=await runMediaBuffer(tools.ffmpegPath,["-v","error","-nostdin",...LOCAL_INPUT_OPTIONS,"-i",path,
    "-map","0:v:0","-an","-sn","-vf","select='"+points.map(f=>"eq(n,"+f+")").join("+")+"'",
    "-frames:v",String(points.length),"-fps_mode","passthrough","-c:v","png","-f","image2pipe","pipe:1"],
    AbortSignal.timeout(60000),16*1024*1024);
  const end=Buffer.from("0000000049454e44ae426082","hex");
  let off=0;
  const images=points.map(frame=>{
    const i=data.indexOf(end,off);
    if(i<0||data.toString("hex",off,off+8)!=="89504e470d0a1a0a")throw Error("成片静帧未完整解码。");
    const bytes=data.subarray(off,i+end.length);off=i+end.length;
    return {id:"f"+frame,frame,bytes,sha256:createHash("sha256").update(bytes).digest("hex"),mimeType:"image/png" as const};
  });
  if(off!==data.length)throw Error("成片静帧数量有误。");
  return images;
}
