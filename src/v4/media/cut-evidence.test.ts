import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect,it } from "vitest";
import { cutEvidence,samples } from "./cut-evidence";
import { fingerprint, MEDIA_TICKS_PER_SECOND, runMedia } from "./process";

const tools={
  ffmpegPath:process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath:process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe",
};
const step=MEDIA_TICKS_PER_SECOND/24;

it("保持原有抽帧数量，在疑点之前看清接触与最后一个全景帧",()=>{
  const focus={risk:66,fps:24};
  expect(samples(0,96,1,focus)).toEqual([0,23,40,52,60,66,81,95]);
  expect(samples(0,96,0,focus)).toEqual(samples(0,96,0));
  expect(samples(0,96,1)).toEqual([0,10,23,40,57,71,86,95]);
  for(const risk of [0,8,94,95,120,4.2])expect(samples(0,96,1,{...focus,risk})).toEqual(samples(0,96,1));
});

it("keeps original frame indices and estimates the first sustained sound without treating silence as speech",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"aivora-cut-test-"));
  try {
    const sources=[];
    for (const takeId of ["prior","target"]) {
      const path=join(dir,takeId+".mov");
      await runMedia(tools.ffmpegPath,["-nostdin","-v","error","-f","lavfi","-i","testsrc2=size=160x90:rate=24:duration=3",
        "-f","lavfi","-i","sine=frequency=440:sample_rate=48000:duration=3","-af",
        takeId==="prior" ? "volume=0" : "volume=0:enable='not(between(t,1,1.6)+between(t,2,2.35))'",
        "-c:v","libx264","-pix_fmt","yuv420p","-c:a","pcm_s16le",path]);
      sources.push({path,takeId,sha256:(await fingerprint(path)).sha256,sourceInTick:12*step,sourceOutTick:60*step});
    }
    const {images,tracks}=await cutEvidence({tools,sources});
    expect(tracks[0]).toEqual({fps:24,frames:72,width:160,height:90,speechStart:null,speechEnd:null});
    expect(tracks[1]!.speechStart).toBeGreaterThanOrEqual(23);
    expect(tracks[1]!.speechStart).toBeLessThanOrEqual(25);
    expect(tracks[1]!.speechEnd).toBeGreaterThanOrEqual(37);
    expect(tracks[1]!.speechEnd).toBeLessThanOrEqual(41);
    for (const source of [0,1]) {
      const group=images.filter(i=>i.source===source);
      expect(group).toHaveLength(source===0?4:8);
      expect(group[0]!.frame).toBe(12);
      expect(group.at(-1)!.frame).toBe(59);
      for (const image of group) {
        expect(image.mimeType).toBe("image/jpeg");
        expect(image.sha256).toBe(createHash("sha256").update(image.bytes).digest("hex"));
      }
    }
    const [a,b]=sources;
    await expect(cutEvidence({tools,sources:[{...a!,sourceInTick:1},b!]})).rejects.toThrow(/整帧/);
    await expect(cutEvidence({tools,sources:[{...a!,sha256:"0".repeat(64)},b!]})).rejects.toThrow(/摘要/);
    const stop=new AbortController();
    stop.abort();
    await expect(cutEvidence({tools,sources,signal:stop.signal})).rejects.toThrow(/取消/);
  } finally {await rm(dir,{recursive:true,force:true});}
},30000);
