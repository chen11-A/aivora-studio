import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { compileTimeline, TICKS_PER_AUDIO_SAMPLE, ticksPerFrame, type RenderPlan } from "../timeline";
import { renderPcm } from "../media";
import { exportOtioPackage, verifyOtioPackage } from "./index";
import { exportKdenliveExactAvStemPackage, verifyKdenliveExactAvStemPackage, verifyKdenliveExactVideoPackage } from "./kdenlive-exact";

// Real narrow AV stem backend test. All audio is deterministic non-musical PCM.
const ffmpegPath=process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg";
const ffprobePath=process.env.AIVORA_FFPROBE_PATH||process.env.FFPROBE_PATH||"ffprobe";
const tools={ffmpegPath,ffprobePath};
const rate={num:30,den:1}, pictureFrames=64,sourceFrames=90,totalSamples=102400;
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
 const w=160,h=90,raw=Buffer.alloc(w*h*sourceFrames);
 for(let n=0;n<sourceFrames;n++)for(let y=0;y<h;y++)for(let x=0;x<w;x++){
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
const pictureRanges=[[10,30],[40,64],[20,40]] as const;
const pictureIds=pictureRanges.flatMap(([start,end])=>Array.from({length:end-start},(_,i)=>start+i));
function frameIds(path:string):number[] {
 const raw=ff(["-i",path,"-map","0:v:0","-vf","scale=80:40:flags=area,format=gray",
    "-pix_fmt","gray","-f","rawvideo","-threads","1","-"]);
 expect(raw.length%3200).toBe(0);
 const ids:number[]=[];
 for(let n=0;n<raw.length/3200;n++){
  let id=0;
  for(let b=0;b<8;b++){
   const top=raw[n*3200+10*80+10*b+5]!,bottom=raw[n*3200+30*80+10*b+5]!;
   expect((top<70&&bottom>180)||(top>180&&bottom<70)).toBe(true);
   if(top>128)id|=1<<b;
  }
  ids.push(id);
 }
 return ids;
}
function buildPlan(spans:Piece[],transition=false):RenderPlan {
 let pos=0;
 const v={id:"V1",kind:"video" as const,clips:pictureRanges.map(([start,end],i)=>{
   const clip={id:"picture"+i,assetId:"v",sourceInTick:start*ticksPerFrame(rate),
    sourceOutTick:end*ticksPerFrame(rate),timelineStartTick:pos*ticksPerFrame(rate),
    ...(transition&&i===1?{transitionIn:{kind:"dissolve" as const,frames:3,leftClipId:"picture0"}}:{})};
   pos+=end-start;return clip;
 })};
 return compileTimeline({version:1,frameRate:rate,width:1280,height:720,audioMode:"tracks",tracks:[
  v,...tracks.map(trackId=>({id:trackId,kind:"audio" as const,clips:spans.filter(p=>p.trackId===trackId).map(clipPiece)}))
 ]});
}
type AvManifest = {schema:string;originalManifestSha256:string;originalTimelineSha256:string;timelineSha256:string;
 originalMediaBytes:number;proxyBytes:number;occurrences:{clipId:string;assetId:string;originalPath:string;originalSha256:string;
 sourceInFrame:number;sourceOutFrameExclusive:number;timelineStartFrame:number;frameCount:number;path:string;sha256:string;
 decoded:{count:number;orderedFrameMd5Sha256:string};presentation:{timeBase:string;startPts:number;frameCount:number;frameDurationTs:number;durationTs:number}}[];
 audio:{sources:{assetId:string;originalPath:string;originalSha256:string;codec:string;sampleCount:number;sampleRate:number;channels:number;startSample:number}[];
 stems:{trackId:string;path:string;sha256:string;byteLength:number;spans:{clipId:string;assetId:string;originalPath:string;originalSha256:string;
  sourceInSample:number;sourceOutSampleExclusive:number;timelineStartSample:number;timelineEndSampleExclusive:number}[];
  decoded:{codec:string;sampleRate:number;channels:number;startSample:number;sampleCount:number;orderedPcmF32Sha256:string}}[];stemBytes:number}};
it("exports and verifies actual AV stems for A/B overlap with original package and v2 non-zero repeated picture ranges",async()=>{
 const root=await mkdtemp(join(tmpdir(),"aivora-av-stems-"));
 try{
  const paths={v:join(root,"源画面 #.mp4"),a:join(root,"源A #.wav"),b:join(root,"源B #.wav"),c:join(root,"源C #.wav")};
  video(paths.v);
  const sources={a:pcm(0xa341316c,1,4096),b:pcm(0xc8013ea4,-1,4096),c:pcm(0x9e3779b9,1,1024)};
  for(const id of ["a","b","c"] as const)wav(paths[id],sources[id]);
  const outputs:string[]=[];
  const opts={name:"AV 整轨正控",revision:1,purpose:"production" as const};
  for(const c of cases){
   const dest=join(root,"relocated # 中文 "+c.name);await mkdir(dest);
   const plan=buildPlan(c.spans);
   expect(plan.totalFrames).toBe(pictureFrames);expect(pictureIds).toHaveLength(pictureFrames);expect(plan.totalAudioSamples48k).toBe(totalSamples);
   const av=await exportKdenliveExactAvStemPackage(plan,resolver(paths),join(dest,"package"),tools,opts);
   expect(av).toMatchObject({receivingClient:"not-tested",proxyCount:3,stemCount:2});
   const manifest=JSON.parse(await readFile(av.manifestPath,"utf8")) as AvManifest;
   expect(manifest.schema).toBe("aivora-kdenlive-exact-av-stems-v1");
   expect(manifest.audio.stemBytes).toBe(av.stemBytes);
   const originalMeta=JSON.parse(await readFile(join(av.originalPackagePath,"manifest.json"),"utf8")) as {media:Inventory[]};
   expect(originalMeta.media).toHaveLength(4);
   expect(await readdir(join(av.originalPackagePath,"media"))).toHaveLength(4);
   expect(av.originalMediaBytes).toBe(originalMeta.media.reduce((n,m)=>n+m.byteLength,0));
   const originalManifest=await readFile(join(av.originalPackagePath,"manifest.json"));
   const originalTimeline=await readFile(join(av.originalPackagePath,"timeline.otio"));
   const direct=await exportOtioPackage(plan,resolver(paths),join(root,"plain-"+c.name),tools,opts);
   expect((await readFile(direct.manifestPath)).equals(originalManifest)).toBe(true);
   expect((await readFile(direct.timelinePath)).equals(originalTimeline)).toBe(true);
   expect((await verifyOtioPackage(av.originalPackagePath)).mediaCount).toBe(4);
   expect(manifest.originalManifestSha256).toBe(sha(originalManifest));
   expect(manifest.originalTimelineSha256).toBe(sha(originalTimeline));
   const canonicalResolver=resolver(Object.fromEntries(originalMeta.media.map(m=>[m.assetId,join(av.originalPackagePath,m.path)])));
   const v=originalMeta.media.find(m=>m.assetId==="v")!;
   let at=0;
   expect(manifest.occurrences).toHaveLength(pictureRanges.length);
   for(const [i,p] of manifest.occurrences.entries()){
    const [start,end]=pictureRanges[i]!;
    expect(p).toMatchObject({assetId:"v",clipId:"picture"+i,originalPath:"original/"+v.path,originalSha256:v.sha256,
      sourceInFrame:start,sourceOutFrameExclusive:end,timelineStartFrame:at,frameCount:end-start,decoded:{count:end-start}});
    expect(p.presentation.startPts).toBe(0);expect(p.presentation.frameCount).toBe(end-start);
    expect(p.presentation.durationTs).toBe(p.presentation.frameDurationTs*(end-start));
    expect(frameIds(join(av.directory,p.path))).toEqual(Array.from({length:end-start},(_,i)=>start+i));
    expect(sha(await readFile(join(av.directory,p.path)))).toBe(p.sha256);at+=end-start;
   }
   const timeline=JSON.parse(await readFile(av.timelinePath,"utf8"));
   expect(timeline.tracks.children.map((t:{name:string;kind:string;children:unknown[]})=>[t.name,t.kind,t.children.length]))
     .toEqual([["V1","Video",3],["A1","Audio",1],["A2","Audio",1]]);
   for(const [i,track] of timeline.tracks.children.slice(1).entries()){
    const only=track.children[0], stem=manifest.audio.stems[i]!;
    expect(only.media_references.DEFAULT_MEDIA.target_url).toBe(stem.path);
    expect(only.source_range).toMatchObject({start_time:{rate:240000,value:0},duration:{rate:240000,value:tick(totalSamples)}});
   }
   const expectedTracks:Record<string,Buffer>={};
   expect(manifest.audio.sources.map(s=>[s.assetId,s.codec,s.sampleCount,s.startSample,s.sampleRate,s.channels]))
     .toEqual([["a","pcm_s16le",96000,0,48000,2],["b","pcm_s16le",96000,0,48000,2],["c","pcm_s16le",96000,0,48000,2]]);
   const stemInfo=[];
   for(const trackId of tracks){
    const expected16=Buffer.alloc(totalSamples*4);
    const pieces=c.spans.filter(p=>p.trackId===trackId);
    for(const p of pieces)sources[p.assetId].copy(expected16,p.start*4,p.source*4,(p.source+p.end-p.start)*4);
    expectedTracks[trackId]=expected16;
    const expectedF32=exactFloat(expected16);
    const s=manifest.audio.stems.find(x=>x.trackId===trackId)!;
    expect(s.spans).toEqual(pieces.map(p=>{
     const m=originalMeta.media.find(m=>m.assetId===p.assetId)!;
     return {clipId:p.clipId,assetId:p.assetId,originalPath:"original/"+m.path,originalSha256:m.sha256,
       sourceInSample:p.source,sourceOutSampleExclusive:p.source+p.end-p.start,timelineStartSample:p.start,timelineEndSampleExclusive:p.end};
    }));
    const file=join(av.directory,s.path),actual=decodeFloat(file);
    expect(s.decoded).toEqual({codec:"pcm_f32le",sampleRate:48000,channels:2,startSample:0,
      sampleCount:totalSamples,orderedPcmF32Sha256:sha(expectedF32)});
    expect(actual.length).toBe(totalSamples*8);expect(actual.equals(expectedF32)).toBe(true);
    expect(sha(await readFile(file))).toBe(s.sha256);expect((await stat(file)).size).toBe(s.byteLength);
    await writeFile(join(dest,"expected-"+trackId+".f32le"),expectedF32);
    await writeFile(join(dest,"expected-"+trackId+".s16le"),expected16);
    await writeFile(join(dest,"actual-"+trackId+".f32le"),actual);
    stemInfo.push({trackId,path:s.path,sha256:s.sha256,byteLength:s.byteLength,f32leSha256:sha(actual),sampleCount:totalSamples});
   }
   const mix16=Buffer.alloc(totalSamples*4);let max=0;
   for(let i=0;i<mix16.length;i+=2){
    const sum=expectedTracks.A1!.readInt16LE(i)+expectedTracks.A2!.readInt16LE(i);
    max=Math.max(max,Math.abs(sum));if(Math.abs(sum)>=32768)throw Error("Synthetic mixed fixture clipped");
    mix16.writeInt16LE(sum,i);
   }
   const mixF32=exactFloat(mix16),mix24=exactPcm24(mix16);
   const masterPath=join(root,"master-"+c.name+".wav");
   await renderPcm(plan,canonicalResolver,masterPath,tools);
   const actualMaster=decodeFloat(masterPath);expect(actualMaster.equals(mixF32)).toBe(true);
   await writeFile(join(dest,"expected-mix.s16le"),mix16);
   await writeFile(join(dest,"expected-mix.s24le"),mix24);
   await writeFile(join(dest,"expected-mix.f32le"),mixF32);
   await writeFile(join(dest,"actual-original-master.f32le"),actualMaster);
   await writeFile(join(dest,"expected.json"),JSON.stringify({case:c.name,width:1280,height:720,rate:30,frames:64,
      pictureIds,pictureRanges,sampleRate:48000,channels:2,totalSamples,
      sourceSamples:96000,spans:c.spans,sourcePcmSha256:Object.fromEntries(Object.entries(sources).map(([k,b])=>[k,sha(b)])),
      originalManifestSha256:sha(originalManifest),originalTimelineSha256:sha(originalTimeline),
      receiverManifestSha256:sha(await readFile(av.manifestPath)),receiverTimelineSha256:sha(await readFile(av.timelinePath)),
      stemInfo,expectedMixS16Sha256:sha(mix16),expectedMixS24Sha256:sha(mix24),expectedMixF32Sha256:sha(mixF32),
      actualOriginalMasterF32Sha256:sha(actualMaster),peakAbsS16:max,
      limitation:"Synthetic integer marks within headroom only; full independent float stems, original sample provenance retained, clip level native edits not supported."},null,2));
   expect(await verifyKdenliveExactAvStemPackage(av.directory)).toMatchObject({stemCount:2,proxyCount:3});
   await expect(verifyKdenliveExactVideoPackage(av.directory)).rejects.toThrow("清单格式");
   outputs.push(dest);
  }
  const aligned=buildPlan(cases[0]!.spans);
  async function rejectsClean(name:string,plan:RenderPlan,resolve=resolver(paths),signal?:AbortSignal,unsupportedFeatures?:string[]){
   const out=join(root,"reject-"+name);
   await expect(exportKdenliveExactAvStemPackage(plan,resolve,out,tools,{...opts,unsupportedFeatures},signal)).rejects.toThrow();
   await expect(stat(out)).rejects.toMatchObject({code:"ENOENT"});
  }
  await rejectsClean("gain",{...aligned,audioSpans:aligned.audioSpans.map(s=>({...s,gain:0.5}))});
  await rejectsClean("pan",{...aligned,audioSpans:aligned.audioSpans.map(s=>({...s,pan:0.5}))});
  await rejectsClean("mixed-native",{...aligned,audioMode:"mixed",
    videoSpans:aligned.videoSpans.map((span,i)=>i===0?{...span,nativeAudio:{participation:"native-mix",gain:1}}:span)});
  await rejectsClean("ducking",{...aligned,dialogueDucking:true});
  await rejectsClean("transition",buildPlan(cases[0]!.spans,true));
  await rejectsClean("non-integer-frame-samples",{...aligned,frameRate:{num:30000,den:1001}});
  await rejectsClean("unsupported",aligned,resolver(paths),undefined,["字幕"]);
  const mono=join(root,"unsupported-mono.wav");
  ff(["-i",paths.a,"-map","0:a:0","-ac","1","-c:a","pcm_s16le",mono]);
  await rejectsClean("mono",aligned,resolver({...paths,a:mono}));
  const compressed=join(root,"unsupported-aac.m4a");
  ff(["-i",paths.a,"-map","0:a:0","-c:a","aac",compressed]);
  await rejectsClean("aac",aligned,resolver({...paths,a:compressed}));
  const ac=new AbortController();ac.abort();
  await rejectsClean("pre-cancel",aligned,resolver(paths),ac.signal);
  const during=new AbortController();
  await rejectsClean("during-source",aligned,id=>{if(id==="a")during.abort();return resolver(paths)(id);},during.signal);
  const existing=join(root,"existing");await mkdir(existing);await writeFile(join(existing,"keep.txt"),"保留");
  await expect(exportKdenliveExactAvStemPackage(aligned,resolver(paths),existing,tools,opts)).rejects.toThrow();
  expect(await readdir(existing)).toEqual(["keep.txt"]);expect(await readFile(join(existing,"keep.txt"),"utf8")).toBe("保留");
  for(const path of Object.values(paths))await rename(path,path+".offline");
  for(let i=0;i<outputs.length;i++){
   const dest=outputs[i]!;
   expect(await verifyKdenliveExactAvStemPackage(join(dest,"package"))).toMatchObject({proxyCount:3,stemCount:2});
   expect((await verifyOtioPackage(join(dest,"package/original"))).mediaCount).toBe(4);
   const evidence=process.env.AIVORA_F11_STEM_API_EVIDENCE;
   if(evidence){
    const target=join(evidence,cases[i]!.name);await cp(dest,target,{recursive:true,force:false,errorOnExist:true});
    expect(await verifyKdenliveExactAvStemPackage(join(target,"package"))).toMatchObject({proxyCount:3,stemCount:2});
   }
  }
  const tamper=join(root,"tampered");await cp(join(outputs[0]!,"package"),tamper,{recursive:true});
  const tm=join(tamper,"manifest.json"),m=JSON.parse(await readFile(tm,"utf8")) as AvManifest;
  const f=join(tamper,m.audio.stems[0]!.path),bytes=await readFile(f),changed=Buffer.from(bytes);
  changed[changed.length-1]=changed[changed.length-1]!^1;await writeFile(f,changed);
  await expect(verifyKdenliveExactAvStemPackage(tamper)).rejects.toThrow("音轨摘要");
  await writeFile(f,bytes);m.audio.stems[0]!.spans[0]!.sourceInSample++;
  await writeFile(tm,JSON.stringify(m,null,2)+"\n");
  await expect(verifyKdenliveExactAvStemPackage(tamper)).rejects.toThrow("音轨证据");
 }finally{await rm(root,{recursive:true,force:true});}
},120000);
