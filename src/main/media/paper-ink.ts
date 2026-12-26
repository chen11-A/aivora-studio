import { constants, copyFileSync, lstatSync, mkdirSync } from "node:fs";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { resolveConfinedMediaPath } from "./media-protocol";
import { mkdtemp, rm, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { atFrame, inkFrame, inkReading, inkTimeline, type InkSample, type PaperInk } from "../../shared/paper-ink";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { assertNeutralComposite, assertOutsideInkRange } from "./ink-comparison";
import { inspectLockedVideo } from "./locked-tail-video";
import { renderGlassSign } from "./glass-sign";

export async function renderPaperInk(source: string, p: PaperInk, save: (file: string, reading: ReturnType<typeof inkReading>) => string) {
  const { ffmpegPath, ffprobePath } = await probeFfmpegStatus();
  if (!ffmpegPath || !ffprobePath) throw Error((p.glass ? "店标" : "纸面") + "合成需要本机 FFmpeg 和 FFprobe。");
  const {width,height,count,keys} = p;
  const start=keys[0]!.frame, end=keys[keys.length-1]!.frame;
  if (width*height*count > 124416000 || end>=count ||
    keys.some((k,i)=>!!k.page!==!!keys[0]!.page || k.mask.length!==keys[0]!.mask.length || (i>0 && keys[i-1]!.frame>=k.frame)))
    throw Error(p.glass ? "请缩短素材、按时间标记关键帧并保持袖口和门框标记一致。" :
      "请缩短素材、按时间标记关键帧并保持手指和压页标记一致。");
  const timeline=inkTimeline(keys,count,p.readFrame);
  const clock=paperClock(timeline);
  const check=async(file:string)=>{
    const info=await inspectLockedVideo(ffprobePath,file,true);
    if(info.width!==width || info.height!==height || info.count!==count) throw Error("视频尺寸或帧数与预览不符。");
    return info;
  };
  const input=await check(source);
  const texture=Buffer.from(p.alpha,"base64");
  if(texture.length!==512*256 || texture.toString("base64")!==p.alpha) throw Error("字形数据损坏。");
  const dir=await mkdtemp(path.join(tmpdir(),"aivora-paper-"));
  try {
    const mask=path.join(dir,"mask.gray"), out=path.join(dir,"candidate.mp4");
    const colors=[["-colorspace",input.color_space],["-color_primaries",input.color_primaries],
      ["-color_trc",input.color_transfer],["-color_range",input.color_range]]
      .flatMap(([flag,value])=>flag && value && value!=="unknown" ? [flag,value] : []);
    if (p.glass) {
      const reading = await renderGlassSign({ffmpegPath, ffprobePath, source, out, colors,
        p, texture, fullRange: input.color_range === "pc"});
      await check(out);
      await assertOutsideInkRange(ffmpegPath,source,out,count,start,end);
      return save(out, reading);
    }
    const graph=[
      "color=black:s="+width+"x"+height+":r=24,format=yuv420p[black]",
      "[black][1:v]alphamerge=shortest=1[ink]",
      "[0:v:0][ink]overlay=eof_action=pass:format=yuv420:enable='between(n,"+start+","+end+")'"+clock+"[v]",
    ].join(";");
    const compose = (alpha:string, file:string) => runMediaBinary(ffmpegPath,["-nostdin","-n","-v","error","-xerror","-filter_complex_threads","1",
      "-protocol_whitelist","file","-i",source,
      "-f","rawvideo","-pixel_format","gray","-video_size",width+"x"+height,"-framerate","24","-i",alpha,
      "-filter_complex",graph,"-map","[v]","-map","0:a:0?","-c:a","copy",
      "-c:v","libx264","-threads","2","-preset","veryfast","-qp","0","-pix_fmt","yuv420p",...colors,file]);
    // This compositor leaves the source on its native plane and projects
    // only ink. Test precisely that pipeline with fully transparent ink.
    const blankMask = path.join(dir, "blank.gray"), control = path.join(dir, "blank.mp4");
    const empty = await open(blankMask, "wx");
    try { await empty.truncate(width * height * count); } finally { await empty.close(); }
    await compose(blankMask, control);
    await check(control);
    await assertNeutralComposite(ffmpegPath, source, control, timeline);
    await rm(control);
    await rm(blankMask);
    const stream=await open(mask,"wx");
    const samples = new Map<number, InkSample>();
    try {
      const blank=new Uint8Array(width*height);
      for(let frame=0;frame<count;frame++){
        const k=atFrame(keys,frame);
        const sample = { occluded: false, visible: false };
        const pixels=k?inkFrame(k,texture,width,height,sample):blank;
        if(k) samples.set(frame,sample);
        await stream.writeFile(pixels);
      }
    } finally { await stream.close(); }
    if(!timeline.some(n => samples.get(n)?.visible)) throw Error("文字完全被遮挡或未落在纸面上。");
    await compose(mask,out);
    await check(out);
    await assertOutsideInkRange(ffmpegPath,source,out,count,start,end);
    return save(out, inkReading(keys, timeline, p.text, samples));
  } finally { await rm(dir,{recursive:true,force:true}); }
}

// Select each distinct source once and stamp its first output tick. fps holds it until the next tick.
export function paperClock(map:number[]) {
  if(map.every((n,i)=>n===i)) return "";
  const ticks=map.flatMap((n,i)=>map[i-1]===n?[]:[i]);
  const keep=ticks.map(i=>"eq(n,"+map[i]+")").join("+");
  const holds=ticks.flatMap((t,i)=>i && t-ticks[i-1]!>1 ? ["+"+(t-ticks[i-1]!-1)+"*gte(N,"+i+")"] : []).join("");
  return ",select='"+keep+"',settb=1/24,setpts='N"+holds+"',fps=24,tpad=stop_mode=clone:stop="+map.length+",trim=end_frame="+map.length;
}

export function saveInkCandidate(dir: string, file: string, mediaSha256: string, glass = false) {
  const assets = path.join(dir, "assets");
  mkdirSync(assets, { recursive: true });
  const stat = lstatSync(assets);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("项目素材目录不可用。");
  const mediaPath = (glass ? "assets/glass_" : "assets/paper_") + mediaSha256 + ".mp4";
  try {
    copyFileSync(file, path.join(dir, mediaPath), constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const saved = resolveConfinedMediaPath(dir, mediaPath);
  if (!saved || sha256FileSyncChunked(saved) !== mediaSha256)
    throw Error("同名文件内容不一致或不可用，未覆盖原文件。");
  return { mediaPath, mediaSha256 };
}
