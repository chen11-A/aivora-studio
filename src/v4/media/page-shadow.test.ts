import {spawnSync} from "node:child_process";
import {expect,it} from "vitest";
import {pageShadowGraph} from "./page-shadow";

it("matches moving shade without touching ink, off-layer frames or chroma",()=>{
  const filters=[
    "[0:v]format=yuv420p,split[base][shade_reference]",
    "[base]drawbox=x=16:y=8:w=64:h=48:c=0xC8C8C8:t=fill:enable='eq(n,1)',"+
    "drawbox=x=32:y=20:w=8:h=8:c=black:t=fill:enable='eq(n,1)',split[plate][control]",
  ];
  const corrected=pageShadowGraph(filters,"plate");
  filters.push(`[control][${corrected}]hstack=inputs=2[video]`);
  const result=spawnSync(process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg",
    ["-v","error","-f","lavfi","-i","color=c=0xAA9988:s=96x64:r=3:d=1","-filter_complex",filters.join(";"),
      "-map","[video]","-pix_fmt","yuv420p","-f","rawvideo","pipe:1"],{windowsHide:true});
  expect(result.status,result.stderr.toString()).toBe(0);
  const size=192*64*1.5;
  expect(result.stdout.length).toBe(size*3);
  for(const n of [0,1,2]){
    const f=result.stdout.subarray(n*size,(n+1)*size);
    for(const [offset,width,height] of [[0,96,64],[192*64,48,32],[192*64+96*32,48,32]] as const){
      for(let y=0;y<height;y++){
        const i=offset+width*2*y;
        if(n!==1||offset!==0||y<8||y>=56)
          expect(f.subarray(i,i+width).equals(f.subarray(i+width,i+2*width))).toBe(true);
      }
    }
    if(n===1){
      const i=24*192;
      expect(f[i+96+36]).toBe(f[i+36]);
      expect(f[i+96+4]).toBe(f[i+4]);
      expect(f[i+96+60]!).toBeLessThan(f[i+60]!-10);
    }
  }
});
