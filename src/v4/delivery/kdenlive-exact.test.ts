import { spawnSync } from "node:child_process";
import { cp, mkdtemp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { compileTimeline, type RenderPlan } from "../timeline";
import type { MediaTools } from "../media";
import * as mediaProcess from "../media/process";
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
function probeEntries(path: string, entries: string) {
  const p=spawnSync(tools.ffprobePath,["-v","error","-select_streams","v:0","-show_entries",entries,"-of","json",path],{encoding:"utf8"});
  expect(p.status,p.stderr).toBe(0);
  return JSON.parse(p.stdout);
}
type Presentation = {timeBase:string;startPts:number;frameDurationTs:number;durationTs:number;frameCount:number};
function assertActualPresentation(path: string, fps: {num:number;den:number}, count:number): Presentation {
  const v=probeEntries(path,"stream=time_base,start_pts,duration_ts").streams[0];
  const [num,den] = v.time_base.split("/").map(Number);
  const step=fps.den*den/(fps.num*num);
  expect(Number.isSafeInteger(step)).toBe(true);
  expect(v.start_pts).toBe(0);expect(v.duration_ts).toBe(step*count);
  const packets=probeEntries(path,"packet=pts,dts,duration").packets;
  const frames=probeEntries(path,"frame=best_effort_timestamp,duration,pkt_duration").frames;
  expect(packets).toHaveLength(count);expect(frames).toHaveLength(count);
  for(let i=0;i<count;i++){
    expect(packets[i]).toMatchObject({pts:i*step,dts:i*step,duration:step});
    expect(frames[i].best_effort_timestamp).toBe(i*step);
    expect(frames[i].duration??frames[i].pkt_duration).toBe(step);
  }
  return {timeBase:v.time_base,startPts:v.start_pts,frameDurationTs:step,durationTs:v.duration_ts,frameCount:count};
}
function frameDigests(path:string): string[] {
  return ffmpeg(["-i",path,"-map","0:v:0","-fps_mode","passthrough","-c:v","rawvideo","-pix_fmt","yuv420p","-threads","1","-f","framemd5","-"])
    .toString("utf8").split(/\r?\n/).filter(line=>line&&!line.startsWith("#")).map(line=>line.split(",").at(-1)!.trim());
}
// Build a real malformed MP4 sample table from a disposable valid proxy.
// Only metadata after mdat changes: the elementary video bytes do not move.
type Atom={start:number,end:number,data:number};
function box(bytes:Buffer,start:number,end:number,name:string):Atom {
  for(let at=start;at+8<=end;){
    const size=bytes.readUInt32BE(at);expect(size).toBeGreaterThanOrEqual(8);expect(at+size).toBeLessThanOrEqual(end);
    if(bytes.toString("ascii",at+4,at+8)===name)return {start:at,end:at+size,data:at+8};
    at+=size;
  }
  throw Error("Missing test MP4 box "+name);
}
async function zeroLastSample(path:string,count:number) {
  const identicalPixels=frameDigests(path);
  expect(identicalPixels).toHaveLength(count);
  const bytes=await readFile(path),moov=box(bytes,0,bytes.length,"moov"),mdat=box(bytes,0,bytes.length,"mdat");
  expect(mdat.end).toBeLessThanOrEqual(moov.start);
  const trak=box(bytes,moov.data,moov.end,"trak"),mdia=box(bytes,trak.data,trak.end,"mdia"),
    mdhd=box(bytes,mdia.data,mdia.end,"mdhd"),minf=box(bytes,mdia.data,mdia.end,"minf"),
    stbl=box(bytes,minf.data,minf.end,"stbl"),stts=box(bytes,stbl.data,stbl.end,"stts");
  expect(bytes.readUInt32BE(stts.data+4)).toBe(1);expect(bytes.readUInt32BE(stts.data+8)).toBe(count);
  const step=bytes.readUInt32BE(stts.data+12);expect(step).toBeGreaterThan(0);
  // These small test MP4s have a version-zero media header.
  expect(bytes[mdhd.data]).toBe(0);
  expect(bytes.readUInt32BE(mdhd.data+16)).toBe(count*step);
  const mvhd=box(bytes,moov.data,moov.end,"mvhd"),tkhd=box(bytes,trak.data,trak.end,"tkhd"),
    edts=box(bytes,trak.data,trak.end,"edts"),elst=box(bytes,edts.data,edts.end,"elst");
  expect([bytes[mvhd.data],bytes[tkhd.data],bytes[elst.data]]).toEqual([0,0,0]);
  expect(bytes.readUInt32BE(elst.data+4)).toBe(1);
  // As in the real bad P3O MP4, movie/track/edit list all end at the
  // shortened media duration (movie timescale can round up to a millisecond).
  const movieScale=bytes.readUInt32BE(mvhd.data+12),mediaScale=bytes.readUInt32BE(mdhd.data+12);
  const movieDuration=Math.ceil((count-1)*step*movieScale/mediaScale);
  bytes.writeUInt32BE(movieDuration,mvhd.data+16);bytes.writeUInt32BE(movieDuration,tkhd.data+20);
  bytes.writeUInt32BE(movieDuration,elst.data+8);
  bytes.writeUInt32BE((count-1)*step,mdhd.data+16);
  for(const parent of [moov,trak,mdia,minf,stbl])bytes.writeUInt32BE(parent.end-parent.start+8,parent.start);
  const replacement=Buffer.alloc(32);
  bytes.copy(replacement,0,stts.start,stts.end);
  replacement.writeUInt32BE(replacement.length,0);replacement.writeUInt32BE(2,12);
  replacement.writeUInt32BE(count-1,16);replacement.writeUInt32BE(step,20);
  replacement.writeUInt32BE(1,24);replacement.writeUInt32BE(0,28);
  await writeFile(path,Buffer.concat([bytes.subarray(0,stts.start),replacement,bytes.subarray(stts.end)]));
  const realFrames=probeEntries(path,"frame=best_effort_timestamp,duration,pkt_duration").frames;
  expect(realFrames).toHaveLength(count);
  expect(realFrames.at(-1)!.best_effort_timestamp).toBe((count-1)*step);
  expect(probeEntries(path,"stream=duration_ts").streams[0].duration_ts).toBe((count-1)*step);
  // Some decoders infer a nominal last frame duration from the bitstream,
  // despite the MP4 sample table having a zero-duration last sample. The
  // actual stream span still cannot present that frame for a full interval.
  const written=await readFile(path);
  expect(written.readUInt32BE(stts.start+12)).toBe(2);
  expect(written.readUInt32BE(stts.start+16)).toBe(count-1);
  expect(written.readUInt32BE(stts.start+20)).toBe(step);
  expect(written.readUInt32BE(stts.start+24)).toBe(1);
  expect(written.readUInt32BE(stts.start+28)).toBe(0);
  expect(frameDigests(path)).toEqual(identicalPixels);
}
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
      expect(p.presentation).toEqual(assertActualPresentation(proxy,{num:30,den:1},30));
    }
    expect(manifest.schema).toBe("aivora-kdenlive-exact-video-v2");
    const savedManifest=await readFile(exact.manifestPath);
    // A v1 experimental receipt cannot claim presentation-duration validation;
    // the original source and package must not be automatically migrated or removed.
    await writeFile(exact.manifestPath,JSON.stringify({...manifest,schema:"aivora-kdenlive-exact-video-v1"}));
    await expect(verifyKdenliveExactVideoPackage(exact.directory)).rejects.toThrow(/旧版.+展示时长.+重新生成/);
    expect(await readFile(join(exact.originalPackagePath,"manifest.json"))).toEqual(await readFile(direct.manifestPath));
    const tampered=structuredClone(manifest);tampered.occurrences[0].presentation.durationTs-=tampered.occurrences[0].presentation.frameDurationTs;
    await writeFile(exact.manifestPath,JSON.stringify(tampered));
    await expect(verifyKdenliveExactVideoPackage(exact.directory)).rejects.toThrow(/展示时长/);
    await writeFile(exact.manifestPath,savedManifest);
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

  it("preserves actual late B-frame source presentation including every last sample and fractional/single-frame duration",async()=>{
    const long=join(root,"long-b-frames.mp4"),fractional=join(root,"fractional-b-frames.mp4");
    for(const [path,rate,count] of [[long,"30",840],[fractional,"30000/1001",90]] as const){
      ffmpeg(["-f","lavfi","-i",`testsrc2=s=320x180:r=${rate}`,"-frames:v",String(count),"-an","-c:v","libx264","-threads","2",
        "-preset","veryfast","-crf","20","-g","60","-keyint_min","60","-sc_threshold","0","-pix_fmt","yuv420p",path]);
      expect(probeEntries(path,"stream=has_b_frames").streams[0].has_b_frames).toBeGreaterThan(0);
    }
    const sourcesForTest=new Map([["long",long],["fractional",fractional]]);
    const resolveForTest=(id:string)=>sourcesForTest.get(id)!;
    const cases=[
      {name:"late",id:"long",fps:{num:30,den:1},frameTick:8000,ranges:[[750,822],[768,840]]},
      {name:"fractional",id:"fractional",fps:{num:30000,den:1001},frameTick:8008,ranges:[[60,90],[89,90]]},
    ];
    let longPlan:RenderPlan|undefined;
    for(const item of cases){
      let position=0;
      const plan=compileTimeline({version:1,width:320,height:180,frameRate:item.fps,audioMode:"tracks",tracks:[{id:"V1",kind:"video",clips:
        item.ranges.map(([start,end],i)=>{
          const clip={id:`${item.name}-${i}`,assetId:item.id,sourceInTick:start!*item.frameTick,sourceOutTick:end!*item.frameTick,timelineStartTick:position};
          position+=(end!-start!)*item.frameTick;return clip;
        })}]});
      if(item.id==="long")longPlan=plan;
      const exact=await exportKdenliveExactVideoPackage(plan,resolveForTest,join(root,item.name+"-pack"),tools,options);
      const m=JSON.parse(await readFile(exact.manifestPath,"utf8")),originalPixels=frameDigests(resolveForTest(item.id));
      expect(m.occurrences).toHaveLength(item.ranges.length);
      for(const [i,occurrence] of m.occurrences.entries()){
        const [start,end]=item.ranges[i]!;
        const proxy=join(exact.directory,occurrence.path);
        expect(frameDigests(proxy)).toEqual(originalPixels.slice(start,end));
        expect(occurrence.presentation).toEqual(assertActualPresentation(proxy,item.fps,end!-start!));
        expect(colorDescription(proxy)).toEqual(colorDescription(resolveForTest(item.id)));
      }
      expect(await verifyKdenliveExactVideoPackage(exact.directory)).toMatchObject({proxyCount:item.ranges.length});
    }
    expect(longPlan).toBeDefined();
    // Force the actual test encoder's first output into the historical P3O
    // sample-table condition (72 frames but a zero-duration final sample).
    // Keep real decoding and all production validation/publication code.
    const actualRun=mediaProcess.runMedia;
    let injected=false;
    const spy=vi.spyOn(mediaProcess,"runMedia").mockImplementation(async (...args)=>{
      const result=await actualRun(...args);
      if(args[0]===tools.ffmpegPath&&args[1].includes("-qp")&&args[1].includes("cfr")&&!injected){
        await zeroLastSample(args[1].at(-1)!,72);
        injected=true;
      }
      return result;
    });
    const failedDestination=join(root,"zero-last-sample-rejected");
    try{
      await expect(exportKdenliveExactVideoPackage(longPlan!,resolveForTest,failedDestination,tools,options)).rejects.toThrow(/展示时长/);
      expect(injected).toBe(true);
      await expect(stat(failedDestination)).rejects.toMatchObject({code:"ENOENT"});
    }finally{spy.mockRestore();}
  },60000);

  it("reuses only exact source evidence within an export, still validates every proxy, and cancels a fresh transaction without retained cache",async()=>{
    // Four unique byte-identical staged source/ranges and six repeated occurrences.
    // The marker sources already used by the real receiver fixture are immutable and distinct.
    const spans = [["v1",15],["v2",45],["v1",45],["v2",15],["v1",15],
      ["v2",45],["v1",45],["v2",15],["v1",15],["v2",45]] as const;
    const edited=compileTimeline({version:1,width:1280,height:720,frameRate:{num:30,den:1},audioMode:"tracks",
      tracks:[{id:"V1",kind:"video",clips:spans.map(([assetId,start],i)=>({id:`occurrence-${i}`,assetId,
        sourceInTick:start*8000,sourceOutTick:(start+30)*8000,timelineStartTick:i*T}))}]});
    const sourceBefore=await Promise.all(["v1","v2"].map(id=>mediaProcess.fingerprint(resolver(id))));
    const tree=async (directory:string,prefix=""):Promise<{path:string;sha256:string;byteLength:number}[]>=>{
      const rows:{path:string;sha256:string;byteLength:number}[]=[];
      for(const full of (await readdir(directory,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
        const path=join(directory,full.name),relative=prefix+full.name;
        if(full.isDirectory())rows.push(...await tree(path,relative+"/"));
        else rows.push({path:relative,...await mediaProcess.fingerprint(path)});
      }
      return rows;
    };
    const emptyCounts=()=>({source:0,proxy:0,encode:0,presentation:0});
    let calls=emptyCounts(),cancel:AbortController|undefined,actualCancel=false;
    const output=join(root,"cached-source-full"),cancelled=join(root,"cached-source-cancelled");
    const actualRun=mediaProcess.runMedia;
    const spy=vi.spyOn(mediaProcess,"runMedia").mockImplementation(async (...args)=>{
      const [bin,argv,signal]=args;
      if(bin===tools.ffmpegPath){
        if(argv.includes("framemd5")){
          if(argv.some(arg=>arg.startsWith("trim=start_frame=")))calls.source++;
          else calls.proxy++;
        }else if(argv.includes("-qp")){
          calls.encode++;
          if(cancel&&calls.encode===6){
            const names=await readdir(join(cancelled,"proxies"));
            expect(names.filter(name=>/^\d{6}\.mp4$/.test(name))).toHaveLength(5);
            expect(names.some(name=>name.startsWith(".aivora-media-"))).toBe(true);
            expect(signal).toBe(cancel.signal);
            const running=actualRun(...args); // actual child spawned with the original media helper
            actualCancel=true;
            cancel.abort();
            return await running;
          }
        }
      }else if(bin===tools.ffprobePath&&argv.includes("frame=best_effort_timestamp,duration,pkt_duration"))calls.presentation++;
      return await actualRun(...args);
    });
    try{
      const result=await exportKdenliveExactVideoPackage(edited,resolver,output,tools,options);
      expect(calls).toEqual({source:4,proxy:10,encode:10,presentation:10});
      const manifest=JSON.parse(await readFile(result.manifestPath,"utf8"));
      expect(manifest.occurrences).toHaveLength(10);
      for(const [i,[assetId,start]] of spans.entries()){
        const occurrence=manifest.occurrences[i],proxy=join(result.directory,occurrence.path);
        expect(ids(proxy)).toEqual(list(assetId==="v1"?0:128,start,30));
        expect(occurrence.presentation).toEqual(assertActualPresentation(proxy,{num:30,den:1},30));
        expect(colorDescription(proxy)).toEqual(colorDescription(resolver(assetId)));
      }
      const completeBefore=await tree(output);
      calls=emptyCounts();cancel=new AbortController();
      await expect(exportKdenliveExactVideoPackage(edited,resolver,cancelled,tools,options,cancel.signal)).rejects.toThrow(/取消/);
      expect(actualCancel).toBe(true);
      // A new transaction must recompute all four source ranges despite the earlier export.
      expect(calls).toEqual({source:4,proxy:5,encode:6,presentation:5});
      await expect(stat(cancelled)).rejects.toMatchObject({code:"ENOENT"});
      expect(await tree(output)).toEqual(completeBefore);
      expect(await Promise.all(["v1","v2"].map(id=>mediaProcess.fingerprint(resolver(id))))).toEqual(sourceBefore);
      expect(await verifyKdenliveExactVideoPackage(output)).toMatchObject({proxyCount:10});
    }finally{spy.mockRestore();}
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
