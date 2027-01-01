import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { matteFilter, scanMatte } from "./frame-matte";

const tools = {
  ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
function ff(...args:string[]) {
  const result = spawnSync(tools.ffmpegPath,["-v","error","-nostdin",...args],{
    windowsHide:true, maxBuffer: 48*1024*1024,
  });
  expect(result.status,result.stderr.toString()).toBe(0);
  return result.stdout;
}

it("detects exact run boundaries but never bridges over subtitles, blackouts or short flashes", async()=>{
  const tmp=await mkdtemp(join(tmpdir(),"aivora-matte-"));
  try {
    const path=join(tmp,"trial.mp4");
    const filter=[
      "color=white:s=640x360:r=30:d=4",
      "drawbox=y=0:h=32:c=black:t=fill:enable='between(n,10,104)'",
      "drawbox=y=328:h=32:c=black:t=fill:enable='between(n,11,104)'",
      "drawbox=x=265:y=338:w=70:h=8:c=white:t=fill:enable='between(n,37,45)'",
      "drawbox=c=black:t=fill:enable='between(n,81,95)'",
    ].join(",");
    ff("-f","lavfi","-i",filter,"-c:v","libx264","-crf","0","-pix_fmt","yuv420p",path);
    expect(await scanMatte(path,tools)).toEqual([
      {first:11,end:37,top:32,bottom:32},{first:46,end:81,top:32,bottom:32},
    ]);
    const other=join(tmp,"other.mp4");
    ff("-f","lavfi","-i","color=white:s=640x360:r=24:d=1","-c:v","libx264",other);
    await expect(scanMatte(other,tools)).rejects.toThrow(/30fps/);
  } finally {
    await rm(tmp,{recursive:true,force:true});
  }
},20000);

it("preserves every full-width retained pixel and adjacent frames across multiple matte heights",()=>{
  const runs=[{first:2,end:4,top:32,bottom:32},{first:4,end:7,top:38,bottom:40},{first:8,end:10,top:32,bottom:32}];
  const graph=matteFilter(runs,360);
  const src="color=white:s=640x360:r=30:d=0.4,drawbox=x=0:y=60:w=9:h=190:c=red:t=fill,"+
    "drawbox=x=630:y=70:w=10:h=120:c=blue:t=fill,drawbox=y=0:h=30:c=black:t=fill,drawbox=y=330:h=30:c=black:t=fill";
  const raw=ff("-f","lavfi","-i",src,"-filter_complex",
    "[0:v]split[orig][matte_in];"+graph+";[orig][matte_out]hstack[pair]","-map","[pair]",
    "-pix_fmt","yuv420p","-f","rawvideo","pipe:1");
  const size=1280*360*1.5;
  expect(raw.length).toBe(size*12);
  for(let n=0;n<12;n++){
    const frame=raw.subarray(n*size,(n+1)*size);
    const run=runs.find(r=>r.first<=n && n<r.end);
    for(const [offset,width,scale] of [[0,640,1],[1280*360,320,2],[1280*360+640*180,320,2]] as const) {
      for(let y=(run?.top??0)/scale;y<(360-(run?.bottom??0))/scale;y++){
        const k=offset+y*2*width;
        expect(frame.subarray(k,k+width).equals(frame.subarray(k+width,k+2*width))).toBe(true);
      }
    }
    if(run) {
      expect(frame[720]!).toBeGreaterThan(210);
      expect(frame[359*1280+720]!).toBeGreaterThan(210);
    }
  }
});

it("rejects overlapping, fractional or unbounded instructions and leaves empty graphs untouched",()=>{
  const r={first:10,end:30,top:28,bottom:28};
  expect(matteFilter([],360)).toBe("[matte_in]null[matte_out]");
  expect(()=>matteFilter([r,r],360)).toThrow();
  expect(()=>matteFilter([{...r,top:27.5}],360)).toThrow();
  expect(()=>matteFilter([{...r,end:Infinity}],360)).toThrow();
  expect(()=>matteFilter([r],720)).toThrow();
});
