import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, stat, writeFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { compileTimeline, setVideoTransition, type TimelineDocument } from "../timeline";
import { ExactFramePreviewCache } from "./preview-cache";
import { fingerprint } from "./process";

const tools={ffmpegPath:process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg",ffprobePath:process.env.AIVORA_FFPROBE_PATH||process.env.FFPROBE_PATH||"ffprobe"};
const t=(f:number)=>f*8000;
function ffmpeg(args:string[]):Buffer{
  const result=spawnSync(tools.ffmpegPath,["-v","error","-nostdin","-threads","1","-filter_threads","1",...args],
    {maxBuffer:4*1024*1024,windowsHide:true});
  if(result.status!==0)throw result.error??new Error(result.stderr.toString());
  return result.stdout;
}

describe("verified exact frame LRU",()=>{
  it("renders real picture, reuses exact bytes only for current scope and content, bounds memory, rejects mutation/cancel",async()=>{
    const dir=await mkdtemp(join(tmpdir(),"aivora-preview-lru-"));
    try{
      const a=join(dir,"a.mp4"),b=join(dir,"b.mp4");
      ffmpeg(["-f","lavfi","-i","color=c=red:s=64x36:r=30:d=1","-an","-c:v","libx264","-pix_fmt","yuv420p",a]);
      ffmpeg(["-f","lavfi","-i","color=c=blue:s=64x36:r=30:d=1","-an","-c:v","libx264","-pix_fmt","yuv420p",b]);
      const assets=[{id:"a",...await fingerprint(a)},{id:"b",...await fingerprint(b)}];
      const doc:TimelineDocument={version:1,width:64,height:36,frameRate:{num:30,den:1},tracks:[{id:"v",kind:"video",clips:[
        {id:"a",assetId:"a",sourceInTick:0,sourceOutTick:t(20),timelineStartTick:0},
        {id:"b",assetId:"b",sourceInTick:t(5),sourceOutTick:t(25),timelineStartTick:t(20)},
      ]}]};
      const plan=compileTimeline(setVideoTransition(doc,"v","b",{kind:"dissolve",frames:5}));
      const cache=new ExactFramePreviewCache({entries:2,bytes:100_000,verifiedSources:2});
      const request=(frame:number,name:string,revision=1)=>({projectId:"p",revision,plan,frame,assets,resolveMedia:(id:string)=>id==="a"?a:b,outputPath:join(dir,name),tools});
      expect(await cache.preview(request(17,"miss.png"))).toEqual({cache:"miss"});
      expect(await cache.preview(request(17,"hit.png"))).toEqual({cache:"hit"});
      expect(await readFile(join(dir,"hit.png"))).toEqual(await readFile(join(dir,"miss.png")));
      const pixel=ffmpeg(["-i",join(dir,"hit.png"),"-vf","scale=1:1","-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"]);
      expect(pixel[0]).toBeGreaterThan(90);expect(pixel[2]).toBeGreaterThan(90);
      // New publication path remains immutable even on a hit.
      await expect(cache.preview(request(17,"hit.png"))).rejects.toThrow(/存在/);
      expect(await cache.preview(request(2,"other.png"))).toEqual({cache:"miss"});
      expect(await cache.preview(request(21,"third.png"))).toEqual({cache:"miss"});
      expect(cache.stats().entries).toBe(2);expect(cache.stats().bytes).toBeLessThanOrEqual(100_000);
      expect(await cache.preview(request(17,"evicted.png"))).toEqual({cache:"miss"});
      expect(await cache.preview(request(17,"revision.png",2))).toEqual({cache:"miss"});
      expect(cache.stats().entries).toBe(1);
      await expect(cache.preview(request(17,"old.png"))).rejects.toThrow(/过期/);
      await expect(stat(join(dir,"old.png"))).rejects.toThrow();
      const bytes=await readFile(b),before=await stat(b);
      const mutated=Buffer.from(bytes);mutated[mutated.length-1]!^=1;
      await writeFile(b,mutated);await utimes(b,before.atime,before.mtime);
      // Same length and restored mtime still cannot reuse stale blue contributor bytes.
      await expect(cache.preview(request(17,"changed.png",2))).rejects.toThrow(/身份校验失败/);
      await expect(stat(join(dir,"changed.png"))).rejects.toThrow();
      expect(cache.stats().entries).toBe(0);
      await writeFile(b,bytes);
      expect(await cache.preview(request(17,"restored.png",2))).toEqual({cache:"miss"});
      expect(await readFile(join(dir,"restored.png"))).toEqual(await readFile(join(dir,"miss.png")));
      const abort=new AbortController();abort.abort();
      await expect(cache.preview({...request(17,"aborted.png",2),signal:abort.signal})).rejects.toThrow(/取消/);
      await expect(stat(join(dir,"aborted.png"))).rejects.toThrow();
      let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});
      const pending=cache.preview({...request(17,"stale.png",2),resolveMedia:async(id)=>{await wait;return id==="a"?a:b;}});
      cache.setScope("p",3);release();
      await expect(pending).rejects.toThrow(/修订已变化/);
      await expect(stat(join(dir,"stale.png"))).rejects.toThrow();
      expect(cache.stats().entries).toBe(0);
      expect(await cache.preview({...request(17,"other-project.png",3),projectId:"q"})).toEqual({cache:"miss"});
      cache.clear();expect(cache.stats()).toEqual({entries:0,bytes:0,verifiedSources:0});
    }finally{await rm(dir,{recursive:true,force:true});}
  },30000);
});
