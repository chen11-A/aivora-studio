import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { compileTimeline, TICKS_PER_AUDIO_SAMPLE, ticksPerFrame } from "../timeline";
import { renderIndependentStem, renderPcm } from "../media";
import { exportOtioPackage, verifyOtioPackage } from "./index";

// Diagnostic-only use of actual existing standard export and PCM renderer.
// No production format change. All audio is deterministic non-musical PCM.
const ffmpegPath=process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg";
const ffprobePath=process.env.AIVORA_FFPROBE_PATH||process.env.FFPROBE_PATH||"ffprobe";
const tools={ffmpegPath,ffprobePath};
const rate={num:30,den:1}, pictureFrames=64,totalSamples=102400;
const tick=(sample:number)=>sample*TICKS_PER_AUDIO_SAMPLE;
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
interface Piece {trackId:"A1"|"A2"; assetId:"a"|"b"|"c"; start:number; end:number; source:number; clipId:string}
const cases:{name:string;spans:Piece[]}[]=[
 {name:"A-aligned-overlap",spans:[
  {trackId:"A1",assetId:"a",start:16000,end:40000,source:3200,clipId:"A1-sound0"},
  {trackId:"A1",assetId:"b",start:40000,end:64000,source:6400,clipId:"A1-sound1"},
  {trackId:"A2",assetId:"c",start:32000,end:56000,source:1600,clipId:"A2-overlap"},
 ]},
 {name:"B-off-frame-overlap",spans:[
  {trackId:"A1",assetId:"a",start:16137,end:40701,source:3619,clipId:"A1-sound0"},
  {trackId:"A1",assetId:"b",start:40701,end:64359,source:7283,clipId:"A1-sound1"},
  {trackId:"A2",assetId:"c",start:32203,end:56107,source:2117,clipId:"A2-overlap"},
 ]},
];
const tracks=["A1","A2"] as const;
function ff(args:string[],input?:Buffer):Buffer {
 const p=spawnSync(ffmpegPath,["-nostdin","-v","error",...args],{input,windowsHide:true,maxBuffer:8*1024*1024});
 if(p.status!==0)throw p.error??Error(p.stderr.toString());return p.stdout;
}
function video(path:string):void {
 const w=160,h=90,raw=Buffer.alloc(w*h*pictureFrames);
 for(let n=0;n<pictureFrames;n++)for(let y=0;y<h;y++)for(let x=0;x<w;x++){
  raw[n*w*h+y*w+x]=(((n>>Math.floor(x*8/w))&1)^Number(y>=h/2))?240:16;
 }
 ff(["-f","rawvideo","-pixel_format","gray","-video_size","160x90","-framerate","30","-i","pipe:0","-an",
    "-vf","scale=1280:720:flags=neighbor","-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-preset","ultrafast","-crf","14",path],raw);
}
function pcm(seed:number,sign:number,magnitude:number):Buffer {
 const b=Buffer.alloc(96000*4);let state=seed>>>0;
 for(let n=0;n<96000;n++){
  state^=state<<13;state^=state>>>17;state^=state<<5;state>>>=0;
  b.writeInt16LE(sign*magnitude,n*4);b.writeInt16LE((state&1)?magnitude:-magnitude,n*4+2);
 }
 return b;
}
function wav(path:string,b:Buffer):void {
 ff(["-f","s16le","-ar","48000","-ac","2","-i","pipe:0","-map","0:a:0","-c:a","pcm_s16le",path],b);
}
function exactFloat(s16:Buffer):Buffer {
 const f=Buffer.alloc(s16.length*2);
 for(let i=0;i<s16.length;i+=2)f.writeFloatLE(s16.readInt16LE(i)/32768,i*2);
 return f;
}
function exactPcm24(s16:Buffer):Buffer {
 const b=Buffer.alloc(s16.length/2*3);
 for(let i=0,j=0;i<s16.length;i+=2,j+=3)b.writeIntLE(s16.readInt16LE(i)*256,j,3);
 return b;
}
function decodeFloat(path:string):Buffer {
 return ff(["-i",path,"-map","0:a:0","-c:a","pcm_f32le","-f","f32le","-"]);
}
interface Inventory {assetId:string;path:string;sha256:string;byteLength:number}
function resolver(paths:Record<string,string>){return (id:string)=>{const p=paths[id];if(!p)throw Error("Unknown diagnostic asset");return p;};}
function clipPiece(p:Piece){return {id:p.clipId,assetId:p.assetId,sourceInTick:tick(p.source),
  sourceOutTick:tick(p.source+p.end-p.start),timelineStartTick:tick(p.start)};}
it("uses real independent PCM stems to preserve exact A/B source ranges and overlapping separate tracks",async()=>{
 const root=await mkdtemp(join(tmpdir(),"aivora-f11-stems-"));
 try{
  const paths={v:join(root,"源画面 #.mp4"),a:join(root,"源A #.wav"),b:join(root,"源B #.wav"),c:join(root,"源C #.wav")};
  video(paths.v);
  const sources={a:pcm(0xa341316c,1,4096),b:pcm(0xc8013ea4,-1,4096),c:pcm(0x9e3779b9,1,1024)};
  for(const id of ["a","b","c"] as const)wav(paths[id],sources[id]);
  const videoTrack={id:"V1",kind:"video" as const,clips:[{id:"picture",assetId:"v",sourceInTick:0,
    sourceOutTick:pictureFrames*ticksPerFrame(rate),timelineStartTick:0}]};
  const base={version:1 as const,frameRate:rate,width:1280,height:720,audioMode:"tracks" as const};
  const outputs:string[]=[];
  for(const c of cases){
   const dest=join(root,"relocated # 中文 "+c.name);await mkdir(dest);
   const plan=compileTimeline({...base,tracks:[videoTrack,...tracks.map(trackId=>({id:trackId,kind:"audio" as const,
      clips:c.spans.filter(p=>p.trackId===trackId).map(clipPiece)}))]});
   expect(plan.totalFrames).toBe(64);expect(plan.totalAudioSamples48k).toBe(totalSamples);
   const opts={name:c.name,revision:1,purpose:"production" as const};
   const original=await exportOtioPackage(plan,resolver(paths),join(dest,"original"),tools,opts);
   const originalMeta=JSON.parse(await readFile(original.manifestPath,"utf8")) as {media:Inventory[]};
   const originalManifest=await readFile(original.manifestPath);
   const originalTimeline=await readFile(original.timelinePath);
   const canonicalResolver=resolver(Object.fromEntries(originalMeta.media.map(m=>[m.assetId,join(original.directory,m.path)])));
   expect(originalMeta.media).toHaveLength(4);
   const staging=join(dest,"private-staging");await mkdir(staging);
   const stemMedia:Record<string,string>={v:canonicalResolver("v")};
   const expectedTracks:Record<string,Buffer>={};
   const stemInfo:{trackId:string;assetId:string;sha256:string;byteLength:number;f32leSha256:string;sampleCount:number;originalSpans:unknown[]}[]=[];
   for(const trackId of tracks){
    const expected16=Buffer.alloc(totalSamples*4);
    const pieces=c.spans.filter(p=>p.trackId===trackId);
    for(const p of pieces)sources[p.assetId].copy(expected16,p.start*4,p.source*4,(p.source+p.end-p.start)*4);
    expectedTracks[trackId]=expected16;
    const expectedF32=exactFloat(expected16);
    const assetId="stem-"+trackId, file=join(staging,assetId+".wav");
    const stem=await renderIndependentStem(plan,trackId,canonicalResolver,file,tools);
    expect(stem.probe.audio).toMatchObject({sampleRate:48000,channels:2,startTick:0,durationTick:tick(totalSamples)});
    const actual=decodeFloat(file);
    expect(actual.length).toBe(totalSamples*8);expect(sha(actual)).toBe(sha(expectedF32));expect(actual.equals(expectedF32)).toBe(true);
    expect(sha(await readFile(file))).toBe(stem.sha256);
    await writeFile(join(dest,"expected-"+trackId+".f32le"),expectedF32);
    await writeFile(join(dest,"expected-"+trackId+".s16le"),expected16);
    await writeFile(join(dest,"actual-"+trackId+".f32le"),actual);
    stemMedia[assetId]=file;
    stemInfo.push({trackId,assetId,sha256:stem.sha256,byteLength:stem.byteLength,f32leSha256:sha(actual),sampleCount:totalSamples,
      originalSpans:pieces.map(p=>({...p,sourceOut:p.source+p.end-p.start,
       originalMedia:originalMeta.media.find(m=>m.assetId===p.assetId)!}))});
   }
   const mix16=Buffer.alloc(totalSamples*4);
   let max=0;
   for(let i=0;i<mix16.length;i+=2){
    const sum=expectedTracks.A1!.readInt16LE(i)+expectedTracks.A2!.readInt16LE(i);
    max=Math.max(max,Math.abs(sum));if(Math.abs(sum)>=32768)throw Error('Synthetic mix exceeded integer headroom');
    mix16.writeInt16LE(sum,i);
   }
   const mixF32=exactFloat(mix16),mix24=exactPcm24(mix16);
   const masterPath=join(staging,"original-master.wav");
   const master=await renderPcm(plan,canonicalResolver,masterPath,tools);
   expect(master.probe.audio).toMatchObject({sampleRate:48000,channels:2,startTick:0,durationTick:tick(totalSamples)});
   const actualMaster=decodeFloat(masterPath);expect(sha(actualMaster)).toBe(sha(mixF32));expect(actualMaster.equals(mixF32)).toBe(true);
   await writeFile(join(dest,"expected-mix.s16le"),mix16);
   await writeFile(join(dest,"expected-mix.s24le"),mix24);
   await writeFile(join(dest,"expected-mix.f32le"),mixF32);
   await writeFile(join(dest,"actual-original-master.f32le"),actualMaster);
   // Another actual standard export is used only to build the diagnostic
   // receiver representation. No hand-edited OTIO/XML and no new production
   // API. The single source-zero picture is copied for this separate portable
   // diagnostic package; production can reuse the proven video proxy path.
   const receiverPlan=compileTimeline({...base,tracks:[videoTrack,...tracks.map(trackId=>({id:trackId,kind:"audio" as const,
     clips:[{id:"whole-"+trackId,assetId:"stem-"+trackId,sourceInTick:0,sourceOutTick:tick(totalSamples),timelineStartTick:0}]}))]});
   const compat=await exportOtioPackage(receiverPlan,resolver(stemMedia),join(dest,"package"),tools,
      {...opts,name:"Exact sample stem diagnostic "+c.name});
   const compatManifest=await readFile(compat.manifestPath),compatTimeline=await readFile(compat.timelinePath);
   const compatMeta=JSON.parse(compatManifest.toString()) as {media:Inventory[]};
   expect(compatMeta.media).toHaveLength(3);
   const originalV=originalMeta.media.find(m=>m.assetId==="v")!;
   expect(compatMeta.media.find(m=>m.assetId==="v")!.sha256).toBe(originalV.sha256);
   for(const stem of stemInfo){
    const m=compatMeta.media.find(m=>m.assetId===stem.assetId)!;
    expect(m.sha256).toBe(stem.sha256);expect(m.byteLength).toBe(stem.byteLength);
    expect(decodeFloat(join(compat.directory,m.path)).equals(await readFile(join(dest,"expected-"+stem.trackId+".f32le")))).toBe(true);
   }
   expect(await readFile(original.manifestPath)).toEqual(originalManifest);
   expect(await readFile(original.timelinePath)).toEqual(originalTimeline);
   expect((await verifyOtioPackage(original.directory)).mediaCount).toBe(4);
   expect((await verifyOtioPackage(compat.directory)).mediaCount).toBe(3);
   await writeFile(join(dest,"expected.json"),JSON.stringify({case:c.name,width:1280,height:720,rate:30,frames:64,sampleRate:48000,channels:2,totalSamples,
      sourceSamples:96000,spans:c.spans,sourcePcmSha256:Object.fromEntries(Object.entries(sources).map(([k,b])=>[k,sha(b)])),
      originalManifestSha256:sha(originalManifest),originalTimelineSha256:sha(originalTimeline),
      receiverManifestSha256:sha(compatManifest),receiverTimelineSha256:sha(compatTimeline),stemInfo,
      expectedMixS16Sha256:sha(mix16),expectedMixS24Sha256:sha(mix24),expectedMixF32Sha256:sha(mixF32),
      actualOriginalMasterF32Sha256:sha(actualMaster),peakAbsS16:max,
      limitation:"Synthetic exact signed-integer marks within headroom only. Full-length float32 stems keep track-level independent mixing; original package retains source trim/placement provenance. No assertion about clip-level native editing or arbitrary float32 export precision."},null,2));
   await rm(staging,{recursive:true,force:true});
   outputs.push(dest);
  }
  for(const path of Object.values(paths))await rename(path,path+".offline");
  for(let i=0;i<outputs.length;i++){
   const dest=outputs[i]!;
   expect((await verifyOtioPackage(join(dest,"original"))).mediaCount).toBe(4);
   expect((await verifyOtioPackage(join(dest,"package"))).mediaCount).toBe(3);
   const evidence=process.env.AIVORA_F11_STEM_EVIDENCE;
   if(evidence){
    const target=join(evidence,cases[i]!.name);
    await cp(dest,target,{recursive:true,force:false,errorOnExist:true});
    expect((await verifyOtioPackage(join(target,"original"))).mediaCount).toBe(4);
    expect((await verifyOtioPackage(join(target,"package"))).mediaCount).toBe(3);
   }
  }
 }finally{await rm(root,{recursive:true,force:true});}
},60000);
