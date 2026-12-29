import { describe, it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createProject, openProject, type ProjectRepository, type ProjectCommand } from "../core";
import { compileTimeline, setAudioPan, type TimelineDocument } from "../timeline";
import { importMedia, renderPcm, exportMp4 } from ".";
import { exportOtioPackage } from "../delivery";

const tools={ffmpegPath:process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg",ffprobePath:process.env.AIVORA_FFPROBE_PATH||process.env.FFPROBE_PATH||"ffprobe"};
function ffmpeg(args:string[]):Buffer{
  const result=spawnSync(tools.ffmpegPath,["-v","error","-nostdin","-threads","1","-filter_threads","1",...args],
    {maxBuffer:8*1024*1024,windowsHide:true});
  if(result.status!==0)throw result.error??new Error(result.stderr.toString());
  return result.stdout;
}
const t=(s:number)=>Math.round(s*240000);
const decode=(p:string)=>ffmpeg(["-i",p,"-map","0:a","-ar","48000","-ac","2","-f","f32le","pipe:1"]);
function amp(bytes:Buffer,channel:number,hz:number){
  const start=24000,n=9600;let a=0,b=0;
  for(let i=0;i<n;i++){
    const v=bytes.readFloatLE((start+i)*8+channel*4);a+=v*Math.sin(2*Math.PI*hz*i/48000);b+=v*Math.cos(2*Math.PI*hz*i/48000);
  }
  return 2*Math.hypot(a,b)/n;
}

describe("actual independent stereo balance",()=>{
  it("preserves prior center PCM bytes, attenuates the chosen channel without cross-feed, persists one Undo and rejects unsupported OTIO",async()=>{
    const root=await mkdtemp(join(tmpdir(),"aivora-pan-"));
    let repo:ProjectRepository<TimelineDocument>|undefined,serial=0;
    try{
      const videoPath=join(root,"picture.mp4"),audioPath=join(root,"marker.wav"),dir=join(root,"project");
      // Non-musical orthogonal diagnostic tones to measure actual channel amplitudes.
      ffmpeg(["-f","lavfi","-i","color=c=red:s=64x36:r=30:d=2","-an","-c:v","libx264","-pix_fmt","yuv420p",videoPath]);
      ffmpeg(["-f","lavfi","-i","aevalsrc=0.2*sin(2*PI*400*t)|0.4*sin(2*PI*700*t):s=48000:d=1","-c:a","pcm_f32le",audioPath]);
      const empty:TimelineDocument={version:1,frameRate:{num:30,den:1},width:64,height:36,audioMode:"tracks",tracks:[]};
      repo=createProject(dir,{title:"balance fixture",timeline:empty,episodes:[{id:"e",title:"episode"}],scenes:[{id:"s",episodeId:"e",title:"scene"}],shots:[{id:"shot",sceneId:"s",title:"shot"}]});
      const run=(command:ProjectCommand<TimelineDocument>)=>repo!.execute({expectedRevision:repo!.snapshot().revision,operationId:`op-${++serial}`,command});
      const video=await importMedia(videoPath,dir,tools),audio=await importMedia(audioPath,dir,tools);
      run({type:"addAsset",asset:video});run({type:"addAsset",asset:audio});
      const timeline:TimelineDocument={...empty,tracks:[
        {id:"v",kind:"video",clips:[{id:"shot",assetId:video.id,sourceInTick:0,sourceOutTick:t(2),timelineStartTick:0}]},
        {id:"audio",kind:"audio",clips:[{id:"tone",assetId:audio.id,sourceInTick:0,sourceOutTick:t(1),timelineStartTick:0,audioRole:"sfx",gain:1}]},
      ]};
      const initial=run({type:"replaceTimeline",timeline}),resolver=(id:string)=>repo!.resolveAssetPath(id);
      const measure=async(doc:TimelineDocument,name:string)=>{
        const path=join(root,name+".wav");await renderPcm(compileTimeline(doc),resolver,path,tools);return decode(path);
      };
      const original=await measure(timeline,"original"),center=await measure(setAudioPan(timeline,"audio","tone",0),"center");
      expect(center).toEqual(original);
      expect(amp(original,0,400)).toBeCloseTo(.2,4);expect(amp(original,1,700)).toBeCloseTo(.4,4);
      const right=setAudioPan(timeline,"audio","tone",.5);
      const changed=run({type:"replaceTimeline",timeline:right});
      expect(changed.revision).toBe(initial.revision+1);
      expect(compileTimeline(right).audioSpans[0]?.pan).toBe(.5);
      const shifted=await measure(right,"right");
      expect(amp(shifted,0,400)).toBeCloseTo(.1,4);expect(amp(shifted,1,700)).toBeCloseTo(.4,4);
      expect(amp(shifted,0,700)).toBeLessThan(.001);expect(amp(shifted,1,400)).toBeLessThan(.001);
      const left=await measure(setAudioPan(timeline,"audio","tone",-1),"left");
      expect(amp(left,0,400)).toBeCloseTo(.2,4);expect(amp(left,1,700)).toBeLessThan(.001);
      const mp4=join(root,"right.mp4");await exportMp4(compileTimeline(right),resolver,mp4,tools);
      const actual=decode(mp4);expect(amp(actual,0,400)).toBeCloseTo(.1,1);expect(amp(actual,1,700)).toBeCloseTo(.4,1);
      await expect(exportOtioPackage(compileTimeline(right),resolver,join(root,"otio"),tools,{name:"fixture",revision:changed.revision,purpose:"production"})).rejects.toThrow(/声道平衡/);
      expect(()=>setAudioPan(timeline,"audio","tone",1.1)).toThrow(/平衡/);
      expect(()=>setAudioPan(timeline,"audio","tone",NaN)).toThrow(/平衡/);
      expect(()=>setAudioPan(timeline,"v","shot",.5)).toThrow(/独立音频/);
      repo.close();repo=openProject(dir);expect(repo.snapshot()).toEqual(changed);
      const undone=repo.undo(changed.revision,"undo-pan");expect(undone.timeline).toEqual(initial.timeline);
      repo.close();repo=openProject(dir);expect(repo.snapshot()).toEqual(undone);
    }finally{repo?.close();await rm(root,{recursive:true,force:true});}
  },30000);
});
