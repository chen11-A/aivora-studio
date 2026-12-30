import { spawnSync } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compileTimeline, type RenderPlan } from "../timeline";
import type { MediaTools } from "../media";
import { exportOtioPackage, verifyOtioPackage, type OtioOptions } from "./index";
import { exportKdenliveExactVideoPackage, verifyKdenliveExactVideoPackage } from "./kdenlive-exact";

const tools: MediaTools = { ffmpegPath: process.env.AIVORA_FFMPEG_PATH || process.env.FFMPEG_PATH || "ffmpeg",
  ffprobePath: process.env.AIVORA_FFPROBE_PATH || process.env.FFPROBE_PATH || "ffprobe" };
const options: OtioOptions = { name: "精确兼容正控", revision: 1, purpose: "production" };
const T = 240000;
let root: string;
let sources: Map<string, string>;
function ffmpeg(args: string[], input?: Buffer): Buffer {
  const p = spawnSync(tools.ffmpegPath, ["-nostdin", "-v", "error", ...args], { input, windowsHide: true });
  if (p.status !== 0) throw p.error ?? new Error(p.stderr.toString());
  return p.stdout;
}
// Nonprivate, uniquely decodable source frame IDs with opposite top/bottom
// bits prevent a black/frozen placeholder from passing the verification.
function markerVideo(path: string, base: number, explicitColor = false) {
  const w = 160, h = 90, count = 90;
  const raw = Buffer.alloc(w*h*count);
  for (let n = 0; n < count; n++) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const bit = ((base+n) >> Math.floor(x*8/w)) & 1;
    raw[n*w*h+y*w+x] = (bit ^ Number(y>=h/2)) ? 240 : 16;
  }
  ffmpeg(["-f","rawvideo","-pixel_format","gray","-video_size",`${w}x${h}`,"-framerate","30","-i","pipe:0","-an",
    "-vf","scale=1280:720:flags=neighbor","-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-preset","ultrafast","-crf","14",
    ...(explicitColor?["-color_range","tv","-colorspace","bt709","-color_primaries","bt709","-color_trc","bt709"]:[]),path],raw);
}
function ids(path: string): number[] {
  const bytes = ffmpeg(["-i",path,"-map","0:v:0","-vf","scale=80:40:flags=area,format=gray","-pix_fmt","gray","-f","rawvideo","-threads","1","-"]);
  expect(bytes.length % 3200).toBe(0);
  const result: number[] = [];
  for(let n=0;n<bytes.length/3200;n++) {
    let id=0;
    for(let b=0;b<8;b++) {
      const top=bytes[n*3200+10*80+10*b+5]!, bottom=bytes[n*3200+30*80+10*b+5]!;
      expect((top<70 && bottom>180) || (top>180 && bottom<70)).toBe(true);
      if(top>128) id|=1<<b;
    }
    result.push(id);
  }
  return result;
}
function colorDescription(path: string) {
  const p=spawnSync(tools.ffprobePath,["-v","error","-select_streams","v:0","-show_streams","-of","json",path],{encoding:"utf8"});
  expect(p.status).toBe(0);
  const v=JSON.parse(p.stdout).streams[0];
  const norm=(value?:string)=>!value || value==="unknown" || value==="N/A" ? "unspecified" : value;
  return {range:norm(v.color_range),space:norm(v.color_space),primaries:norm(v.color_primaries),
    transfer:norm(v.color_transfer),chroma:norm(v.chroma_location),sampleAspect:norm(v.sample_aspect_ratio)};
}
const list = (base: number, start: number, count: number) => Array.from({length:count},(_,i)=>base+start+i);
function resolver(id: string) { const p=sources.get(id); if(!p) throw new Error("未知测试素材"); return p; }
function plan(second="v2", transition=false, audio=false): RenderPlan {
  return compileTimeline({version:1,frameRate:{num:30,den:1},width:1280,height:720,audioMode:"tracks",tracks:[
    {id:"V1",kind:"video",clips:[
      {id:"shot1",assetId:"v1",sourceInTick:T/2,sourceOutTick:1.5*T,timelineStartTick:0},
      {id:"shot2",assetId:second,sourceInTick:T/2,sourceOutTick:1.5*T,timelineStartTick:T,
        ...(transition?{transitionIn:{kind:"dissolve" as const,frames:5,leftClipId:"shot1"}}:{})},
      {id:"repeat",assetId:"v1",sourceInTick:T,sourceOutTick:2*T,timelineStartTick:2*T},
    ]}, ...(audio?[{id:"A1",kind:"audio" as const,clips:[{id:"audio",assetId:"a",sourceInTick:0,sourceOutTick:T,timelineStartTick:0}]}]:[]),
  ]});
}
describe("opt-in Kdenlive exact video candidate (actual FFmpeg)", () => {
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(),"aivora-kdenlive-exact-"));
    const a=join(root,"原素材 A #.mp4"),b=join(root,"原素材 B #.mp4"),mixed=join(root,"24fps.mp4"),
      embedded=join(root,"原声.mp4"),timecode=join(root,"timecode.mp4"),sar=join(root,"non-square.mp4");
    // Same 90-frame real receiver fixture has an actual unannotated range
    // (A, repeated) and an explicitly declared TV/BT.709 source (B).
    markerVideo(a,0); markerVideo(b,128,true);
    ffmpeg(["-f","lavfi","-i","testsrc2=s=1280x720:r=24:d=3","-c:v","libx264","-threads","2","-preset","ultrafast","-pix_fmt","yuv420p",mixed]);
    ffmpeg(["-i",b,"-f","lavfi","-i","sine=frequency=700:sample_rate=48000:duration=3","-map","0:v:0","-map","1:a:0",
      "-c:v","copy","-c:a","aac",embedded]);
    ffmpeg(["-i",b,"-map","0:v:0","-c:v","copy","-timecode","00:00:00:00",timecode]);
    ffmpeg(["-i",b,"-map","0:v:0","-vf","setsar=4/3","-c:v","libx264","-threads","2","-preset","ultrafast","-pix_fmt","yuv420p",sar]);
    sources=new Map([["v1",a],["v2",b],["mixed",mixed],["embedded",embedded],["timecode",timecode],["sar",sar]]);
  },30000);
  afterAll(async()=>{if(root)await rm(root,{recursive:true,force:true});});

  it("retains byte-identical generic package and produces deterministic exact proxies, verifies relocated package, rejects tampering",async()=>{
    const direct = await exportOtioPackage(plan(),resolver,join(root,"standard"),tools,options);
    const exact = await exportKdenliveExactVideoPackage(plan(),resolver,join(root,"兼容 # 包"),tools,options);
    expect(exact).toMatchObject({proxyCount:3,receivingClient:"not-tested"});
    expect(await readFile(join(exact.originalPackagePath,"timeline.otio"))).toEqual(await readFile(direct.timelinePath));
    expect(await readFile(join(exact.originalPackagePath,"manifest.json"))).toEqual(await readFile(direct.manifestPath));
    expect((await verifyOtioPackage(exact.originalPackagePath)).mediaCount).toBe(2);
    const manifest=JSON.parse(await readFile(exact.manifestPath,"utf8"));
    expect(manifest.occurrences.map((p:{sourceInFrame:number;sourceOutFrameExclusive:number})=>[p.sourceInFrame,p.sourceOutFrameExclusive]))
      .toEqual([[15,45],[15,45],[30,60]]);
    expect(manifest.occurrences.map((p:{decoded:{count:number}})=>p.decoded.count)).toEqual([30,30,30]);
    expect(manifest.occurrences[0].originalSha256).toBe(manifest.occurrences[2].originalSha256);
    expect(manifest.originalMediaBytes).toBe((await stat(resolver("v1"))).size+(await stat(resolver("v2"))).size);
    expect(manifest.proxyBytes).toBeGreaterThan(0);
    const timeline=JSON.parse(await readFile(exact.timelinePath,"utf8"));
    expect(timeline.tracks.children[0].children.map((c:{source_range:{start_time:{value:number};duration:{value:number}}})=>
      [c.source_range.start_time.value,c.source_range.duration.value])).toEqual([[0,30],[0,30],[0,30]]);
    const expected=[list(0,15,30),list(128,15,30),list(0,30,30)];
    const untagged=colorDescription(resolver("v1")), tagged=colorDescription(resolver("v2"));
    expect(untagged.range).toBe("unspecified");
    expect(tagged).toMatchObject({range:"tv",space:"bt709"});
    for(const [i,p] of manifest.occurrences.entries()) {
      expect(p.path).toMatch(/\.mp4$/);
      const proxy=join(exact.directory,p.path);
      expect(ids(proxy)).toEqual(expected[i]);
      expect(colorDescription(proxy)).toEqual(i===1?tagged:untagged);
    }
    const moved=join(root,"moved # 中文");
    await rename(exact.directory,moved);
    await rename(resolver("v1"),resolver("v1")+".offline"); await rename(resolver("v2"),resolver("v2")+".offline");
    try {
      expect(await verifyKdenliveExactVideoPackage(moved)).toMatchObject({proxyCount:3,originalMediaBytes:manifest.originalMediaBytes});
      // Optional diagnostic transfer for a later true receiving-client probe.
      if(process.env.AIVORA_KDENLIVE_EXACT_FIXTURE) await cp(moved,process.env.AIVORA_KDENLIVE_EXACT_FIXTURE,{recursive:true,force:false,errorOnExist:true});
      const proxy=join(moved,manifest.occurrences[2].path);
      const actual=await readFile(proxy);
      await writeFile(proxy,Buffer.concat([actual,Buffer.from([99])]));
      await expect(verifyKdenliveExactVideoPackage(moved)).rejects.toThrow(/摘要/);
      await writeFile(proxy,actual);
      timeline.tracks.children[0].children[2].source_range.start_time.value=4;
      await writeFile(join(moved,"timeline.otio"),JSON.stringify(timeline));
      await expect(verifyKdenliveExactVideoPackage(moved)).rejects.toThrow(/不一致/);
    }finally{
      await rename(resolver("v1")+".offline",resolver("v1")); await rename(resolver("v2")+".offline",resolver("v2"));
    }
  },60000);

  it("never silently drops audio, transitions, metadata, or mixed-rate content and does not leave a published output",async()=>{
    const cases: [string,RenderPlan,OtioOptions,RegExp][] = [
      ["explicit-audio",plan("v2",false,true),options,/音频/],
      ["transition",plan("v2",true),options,/转场/],
      ["unsupported",plan(),{...options,unsupportedFeatures:["字幕"]},/效果/],
      ["embedded-audio",plan("embedded"),options,/无音频/],
      ["mixed-rate",plan("mixed"),options,/同 CFR/],
      ["timecode",plan("timecode"),options,/时间码/],
      ["non-square-pixels",plan("sar"),options,/方形像素/],
    ];
    for(const [name,p,o,error] of cases){
      const output=join(root,name);
      await expect(exportKdenliveExactVideoPackage(p,resolver,output,tools,o)).rejects.toThrow(error);
      await expect(stat(output)).rejects.toMatchObject({code:"ENOENT"});
    }
  },60000);

  it("rejects actual H264 frame-side closed captions without changing the lossless generic package", async () => {
    // A53 payloads can be in each decoded H264 frame even when the stream
    // summary says closed_captions=0 and has no stream side_data_list.
    const h264=ffmpeg(["-f","lavfi","-i","color=green:s=160x90:r=30","-frames:v","6",
      "-c:v","libx264","-threads","1","-pix_fmt","yuv420p","-color_range","tv","-colorspace","bt709",
      "-x264-params","aud=1:keyint=1","-f","h264","-"]);
    const payload=Buffer.from("b50031474139340341fffc9420ff","hex");
    const sei=Buffer.concat([Buffer.from([0,0,1,6,4,payload.length]),payload,Buffer.from([0x80])]);
    const starts: {index:number; width:number}[]=[];
    for(let i=0;i<h264.length-2;){
      const width=h264[i]===0 && h264[i+1]===0
        ? h264[i+2]===1 ? 3 : h264[i+2]===0 && h264[i+3]===1 ? 4 : 0 : 0;
      if(width){starts.push({index:i,width});i+=width;}else i++;
    }
    const nals: Buffer[]=[];
    for(const [i,s] of starts.entries()){
      if((h264[s.index+s.width]!&31)===5)nals.push(sei);
      nals.push(h264.subarray(s.index,starts[i+1]?.index??h264.length));
    }
    const source=join(root,"frame-embedded-cc.mkv");
    ffmpeg(["-r","30","-f","h264","-i","pipe:0","-map","0:v:0","-c","copy","-f","matroska",source],Buffer.concat(nals));
    const probe=spawnSync(tools.ffprobePath,["-v","error","-select_streams","v:0","-show_frames",
      "-show_entries","frame=best_effort_timestamp:frame_side_data=side_data_type","-of","compact=p=0:nk=0",source],{encoding:"utf8"});
    expect(probe.status).toBe(0);
    expect(probe.stdout.match(/side_data_type=ATSC A53 Part 4 Closed Captions/g)?.length).toBe(6);
    const cc=compileTimeline({version:1,frameRate:{num:30,den:1},width:160,height:90,audioMode:"tracks",
      tracks:[{id:"V1",kind:"video",clips:[{id:"cc",assetId:"cc",sourceInTick:8000,sourceOutTick:40000,timelineStartTick:0}]}]});
    const std=await exportOtioPackage(cc,()=>source,join(root,"closed-caption-standard"),tools,options);
    await expect(verifyOtioPackage(std.directory)).resolves.toMatchObject({mediaCount:1});
    const manifest=JSON.parse(await readFile(std.manifestPath,"utf8"));
    const sourceBytes=await readFile(source);
    expect(await readFile(join(std.directory,manifest.media[0].path))).toEqual(sourceBytes);
    const output=join(root,"closed-caption-exact");
    await expect(exportKdenliveExactVideoPackage(cc,()=>source,output,tools,options)).rejects.toThrow(/内嵌字幕/);
    await expect(stat(output)).rejects.toMatchObject({code:"ENOENT"});
    expect(await readFile(source)).toEqual(sourceBytes);
    expect(await readFile(join(std.directory,manifest.media[0].path))).toEqual(sourceBytes);
  },30000);

  it("rejects an existing destination without editing it, and honors pre-cancel",async()=>{
    const existing=join(root,"existing"); await mkdir(existing); await writeFile(join(existing,"user.txt"),"keep");
    await expect(exportKdenliveExactVideoPackage(plan(),resolver,existing,tools,options)).rejects.toThrow();
    expect(await readFile(join(existing,"user.txt"),"utf8")).toBe("keep");
    const controller=new AbortController(); controller.abort();
    const cancelled=join(root,"cancelled");
    await expect(exportKdenliveExactVideoPackage(plan(),resolver,cancelled,tools,options,controller.signal)).rejects.toThrow(/取消/);
    await expect(stat(cancelled)).rejects.toMatchObject({code:"ENOENT"});
  });
});
