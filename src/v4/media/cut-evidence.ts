import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { probeMedia } from "./probe";
import { checkAbort, fingerprint, LOCAL_INPUT_OPTIONS, MEDIA_TICKS_PER_SECOND, runMedia } from "./process";
import type { MediaTools } from "./types";

type Source = { takeId:string; path:string; sha256:string; sourceInTick:number; sourceOutTick:number };
type Image = { id:string; source:number; frame:number; mimeType:"image/jpeg"; bytes:Buffer; sha256:string };
type Track = { fps:number; frames:number; width:number; height:number; speechStart:number|null; speechEnd:number|null };
const rate = 16000;

// Speech-band energy only. 20 ms bins, bridge gaps up to 100 ms. No transcription,
// speaker identification or assertion that the sound is dialogue rather than music.
function windowOf(pcm:Buffer, fps:number, first:number, end:number) {
  const unknown = {speechStart:null,speechEnd:null};
  const levels:number[]=[];
  for (let offset=0;offset+640<=pcm.length;offset+=640) {
    let energy=0;
    for (let j=0;j<640;j+=2) energy+=(pcm.readInt16LE(offset+j)/32768)**2;
    levels.push(10*Math.log10(Math.max(1e-12,energy/320)));
  }
  if (levels.length<15) return unknown;
  const sorted=[...levels].sort((a,b)=>a-b);
  const floor=sorted[Math.floor(sorted.length*.1)]!;
  const threshold=Math.max(-48,floor+9,sorted[Math.floor(sorted.length*.95)]!-22);
  let begin=-1,last=-1,count=0;
  for (let i=0;i<=levels.length;i++) {
    if (i<levels.length && levels[i]!>=threshold) {
      if (begin<0) begin=i;
      last=i;
      count++;
    } else if (begin>=0 && (i===levels.length || i-last>5)) {
      if (count>=12 && count/(last-begin+1)>=.5) {
        const speechStart=first+Math.floor(begin*fps/50);
        const speechEnd=Math.min(end,first+Math.ceil((last+1)*fps/50));
        if (speechStart<speechEnd) return {speechStart,speechEnd};
      }
      begin=-1;
      count=0;
    }
  }
  return unknown;
}

export function samples(first:number,end:number,source:number,focus?:{risk:number;fps:number}) {
  // Keep the 4+8 image budget. For a possible handoff, bracket the suspect
  // change and the final full-frame image rather than sampling past both.
  if(source===1&&focus&&Number.isSafeInteger(focus.risk)&&focus.risk>first&&focus.risk<end-1){
    const {risk,fps}=focus;
    const before=risk-Math.max(1,Math.round(.2*fps))-1;
    const near=before-Math.max(1,Math.round(fps/3));
    const indices=[first,first+Math.round((near-first)*.44),first+Math.round((near-first)*.77),
      near,before,risk,Math.round((risk+end-1)/2),end-1];
    if(indices.every((v,i)=>Number.isSafeInteger(v)&&(i===0||v>indices[i-1]!)))return indices;
  }
  // Keep both sides of the join and denser samples around the outgoing
  // handoff / incoming contact than an interval-centred contact sheet.
  const points=source===0 ? [0,.55,.86,1] : [0,.1,.24,.42,.6,.75,.9,1];
  return [...new Set(points.map(p=>first+Math.round(p*(end-first-1))))];
}

/** Absolute zero-based frames, exclusive out. tracks.frames is the untrimmed
 * source count. Speech bounds are estimates in the same frame coordinates. */
export async function cutEvidence(input:{tools:MediaTools;sources:readonly Source[];signal?:AbortSignal;
  focusSecond?:(track:Omit<Track,"speechStart"|"speechEnd">)=>Promise<number|undefined>}):
Promise<{images:Image[];tracks:Track[]}> {
  const {tools,sources,signal}=input;
  checkAbort(signal);
  if (sources.length!==2) throw Error("须依次提供前镜和目标镜两条原片。");
  const images:Image[]=[], tracks:Track[]=[];
  for (const [source,item] of sources.entries()) {
    const {path,sourceInTick:start,sourceOutTick:out,sha256,takeId}=item;
    if (!takeId.trim() || !isAbsolute(path) || !/^[a-f0-9]{64}$/.test(sha256) ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(out) || start<0 || out<=start ||
        !(await lstat(path)).isFile()) throw Error("仅支持有摘要和有效裁窗的本地原片。");
    if ((await fingerprint(path,signal)).sha256!==sha256) throw Error("原片摘要不符。");
    const {video,audio}=await probeMedia(path,tools,signal,{requireUniformVideoDimensions:true});
    if (!video) throw Error("原片缺少视频轨。");
    const fps=video.frameRate.num/video.frameRate.den;
    const step=MEDIA_TICKS_PER_SECOND/fps;
    if (!Number.isInteger(fps) || fps<=0 || !Number.isInteger(step) || start%step || out%step ||
        out/step>video.frameCount || video.frameCount>60*fps) throw Error("仅支持一分钟以内的整帧裁窗、整数恒定帧率原片。");
    const first=start/step,end=out/step;
    const risk=source===1&&first===0&&end===video.frameCount
      ?await input.focusSecond?.({fps,frames:video.frameCount,width:video.width,height:video.height}):undefined;
    const frames=samples(first,end,source,risk===undefined?undefined:{risk,fps});
    const dir=await mkdtemp(join(tmpdir(),"aivora-cut-"));
    try {
      const select=frames.map(f=>"eq(n,"+f+")").join("+");
      const pattern=join(dir,"still-%02d.jpg");
      const wave=join(dir,"band.pcm");
      // copyts retains the offset between audio/video streams. Zero audio samples
      // at the first decoded video PTS and compensate for timestamp gaps.
      const from=Math.round(start*rate/MEDIA_TICKS_PER_SECOND);
      const until=Math.round(out*rate/MEDIA_TICKS_PER_SECOND);
      const filter="asetpts=PTS-("+video.startTick+"/"+MEDIA_TICKS_PER_SECOND+")/TB,"+
        "aresample=16000:async=1:first_pts=0,atrim=start_sample="+from+":end_sample="+until+
        ",highpass=f=120,lowpass=f=3800";
      await runMedia(tools.ffmpegPath,["-hide_banner","-nostdin","-v","error","-xerror","-n","-copyts",
        ...LOCAL_INPUT_OPTIONS,"-noautorotate","-i",path,
        "-map","0:"+video.streamIndex,"-vf","select='"+select+"',scale=w='min(960,iw)':h='min(960,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
        "-fps_mode","passthrough","-frames:v",String(frames.length),"-c:v","mjpeg","-q:v","2","-start_number","0",
        "-f","image2",pattern.replaceAll("%","%%").replace("%%02d.jpg","%02d.jpg"),
        ...(audio ? ["-map","0:"+audio.streamIndex,"-af",filter,"-ac","1","-ar","16000","-c:a","pcm_s16le","-f","s16le",wave] : [])],signal);
      for (const [i,frame] of frames.entries()) {
        checkAbort(signal);
        const bytes=await readFile(join(dir,"still-"+String(i).padStart(2,"0")+".jpg"));
        if (bytes.length<4 || bytes.readUInt16BE(0)!==0xffd8 || bytes.readUInt16BE(bytes.length-2)!==0xffd9)
          throw Error("原片取图不完整。");
        images.push({id:"s"+source+"-f"+frame,source,frame,mimeType:"image/jpeg",bytes,
          sha256:createHash("sha256").update(bytes).digest("hex")});
      }
      const pcm=audio ? await readFile(wave) : Buffer.alloc(0);
      tracks.push({fps,frames:video.frameCount,width:video.width,height:video.height,...windowOf(pcm,fps,first,end)});
      if ((await fingerprint(path,signal)).sha256!==sha256) throw Error("取证期间原片发生变化。");
    } finally { await rm(dir,{recursive:true,force:true}); }
  }
  checkAbort(signal);
  return {images,tracks};
}
