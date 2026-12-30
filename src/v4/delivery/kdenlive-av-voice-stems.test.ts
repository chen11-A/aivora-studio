import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { createProject, openProject } from "../core";
import { validateMcpTimeline } from "../mcp/scope";
import { appendAudioClip, setVideoAudio, compileTimeline, ticksPerFrame, TICKS_PER_AUDIO_SAMPLE, type RenderPlan, type TimelineDocument } from "../timeline";
import {asMixed} from "../app/worker-edits";
import {exportHandoff} from "../app/handoff";
import { importMedia, renderPcm, type ImportedMedia } from "../media";
import { exportOtioPackage, verifyOtioPackage } from "./index";

import { exportKdenliveExactAvStemPackage, verifyKdenliveExactAvStemPackage, verifyKdenliveExactVideoPackage } from "./kdenlive-exact";

const tools={ffmpegPath:process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg",ffprobePath:process.env.AIVORA_FFPROBE_PATH||process.env.FFPROBE_PATH||"ffprobe"};
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const tick=(n:number)=>n*TICKS_PER_AUDIO_SAMPLE;
const rate={num:30,den:1}, total=102400, sourceCanonical=96000, ft=ticksPerFrame(rate);
function call(binary:string,args:string[],input?:Buffer):Buffer {
  const r=spawnSync(binary,args,{input,maxBuffer:8*1024*1024,windowsHide:true});
  if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;
}
const ff=(args:string[],input?:Buffer)=>call(tools.ffmpegPath,["-v","error","-nostdin",...args],input);
function signalPcm(count:number,channels:number,seed:number):Buffer {
  const b=Buffer.alloc(count*channels*2);
  let state=seed;
  for(let n=0;n<count;n++)for(let c=0;c<channels;c++){
    state^=state<<13;state^=state>>>17;state^=state<<5;state>>>=0;
    // Synthetic non-musical, aperiodic marker values with distinct channels.
    const amplitude=channels===1?6200:2100;
    const val=(state%(amplitude*2+1))-amplitude;
    b.writeInt16LE(val,(n*channels+c)*2);
  }
  return b;
}
function wav(path:string,s16:Buffer,hz:number,channels:number){
  ff(["-f","s16le","-ar",String(hz),"-ac",String(channels),"-i","pipe:0","-c:a","pcm_s16le",path],s16);
}
function decode(path:string):Buffer{return ff(["-i",path,"-map","0:a:0","-c:a","pcm_f32le","-f","f32le","-"]);}
function shape(path:string,hz:number,channels:number,count:number,codec:string) {
  const raw=JSON.parse(call(tools.ffprobePath,["-v","error","-select_streams","a:0","-show_streams","-show_frames",
    "-show_entries","stream=codec_name,sample_rate,channels,channel_layout,time_base,start_pts,duration_ts:frame=best_effort_timestamp,nb_samples","-of","json",path]).toString());
  expect(raw.streams).toHaveLength(1);
  const s=raw.streams[0];expect(s).toMatchObject({codec_name:codec,sample_rate:String(hz),channels,time_base:"1/"+hz,duration_ts:count});
  expect(s.start_pts??0).toBe(0);let cursor=0;
  for(const f of raw.frames){expect(f.best_effort_timestamp).toBe(cursor);expect(f.nb_samples).toBeGreaterThan(0);cursor+=f.nb_samples;}
  expect(cursor).toBe(count);
  return {codec,sampleRate:hz,channels,layout:s.channel_layout??"not-reported",timeBase:s.time_base,
    firstPts:raw.frames[0].best_effort_timestamp,decodedSamples:cursor,streamSamples:s.duration_ts,decodedFrames:raw.frames.length};
}
type Piece={source:number;length:number;start:number};
const cases=[
  {name:"A-aligned-overlap",voice:[{source:3200,length:16000,start:32000},{source:65600,length:16000,start:48000}],amb:[{source:6400,length:64000,start:16000}]},
  {name:"B-off-frame-overlap",voice:[{source:3203,length:16002,start:32011},{source:65609,length:16017,start:48013}],amb:[{source:6407,length:64019,start:16013}]},
];
function audioClip(asset:ImportedMedia,p:Piece,id:string,role:"dialogue"|"ambience"){
  return {id,assetId:asset.id,sourceInTick:tick(p.source),sourceOutTick:tick(p.source+p.length),timelineStartTick:tick(p.start),audioRole:role,gain:1};
}
function expectedTrack(canonical:Buffer,pieces:Piece[]):Buffer{
  const b=Buffer.alloc(total*8);
  for(const p of pieces)canonical.copy(b,p.start*8,p.source*8,(p.source+p.length)*8);
  return b;
}
function mix(a:Buffer,b:Buffer):Buffer{
  const r=Buffer.alloc(a.length);
  for(let i=0;i<a.length;i+=4)r.writeFloatLE(Math.fround(a.readFloatLE(i)+b.readFloatLE(i)),i);
  return r;
}
function differences(a:Buffer,b:Buffer) {
  let bits=0,numeric=0,max=0,first:number|undefined;
  expect(a.length).toBe(b.length);
  for(let i=0;i<a.length;i+=4){
    if(a.readUInt32LE(i)!==b.readUInt32LE(i)){bits++;first??=i/4;}
    const d=Math.abs(a.readFloatLE(i)-b.readFloatLE(i));if(d!==0)numeric++;max=Math.max(max,d);
  }
  return {bits,numeric,max,first:first??null};
}
const sourceFrames=90;
function video(path:string):void {
 const w=160,h=90,raw=Buffer.alloc(w*h*sourceFrames);
 for(let n=0;n<sourceFrames;n++)for(let y=0;y<h;y++)for(let x=0;x<w;x++){
  raw[n*w*h+y*w+x]=(((n>>Math.floor(x*8/w))&1)^Number(y>=h/2))?240:16;
 }
 ff(["-f","rawvideo","-pixel_format","gray","-video_size","160x90","-framerate","30","-i","pipe:0","-an",
    "-vf","scale=1280:720:flags=neighbor","-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-preset","ultrafast","-crf","14",path],raw);
}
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

type AudioSource={assetId:string;originalPath:string;originalSha256:string;native:{codec:string;sampleRate:number;channels:number;startSample:number;sampleCount:number;timeBase:string;durationTick:number};canonical:{sampleRate:number;channels:number;startSample:number;sampleCount:number}};
type Span={clipId:string;assetId:string;originalPath:string;originalSha256:string;sourceInTick:number;sourceOutTick:number;timelineStartTick:number;timelineEndTick:number;sourceInCanonicalSample48k:number;sourceOutCanonicalSample48kExclusive:number;timelineStartSample48k:number;timelineEndSample48kExclusive:number;sourceInNativeSampleCoordinate:{numerator:number;denominator:number};sourceOutNativeSampleCoordinateExclusive:{numerator:number;denominator:number}};
type Manifest={schema:string;originalManifestSha256:string;originalTimelineSha256:string;timelineSha256:string;occurrences:{assetId:string;clipId:string;originalPath:string;originalSha256:string;sourceInFrame:number;sourceOutFrameExclusive:number;timelineStartFrame:number;frameCount:number;path:string;sha256:string;presentation:{startPts:number;frameCount:number;frameDurationTs:number;durationTs:number}}[];
audio:{normalizationMode:string;sources:AudioSource[];stems:{trackId:string;path:string;sha256:string;byteLength:number;spans:Span[];decoded:{codec:string;sampleRate:number;channels:number;startSample:number;sampleCount:number;orderedPcmF32Sha256:string}}[];stemBytes:number}};
type Inventory={assetId:string;path:string;sha256:string;byteLength:number};
it("normal managed 24k mono voice, 48k ambience, actual AV v2 export and exact canonical mix",async()=>{
 const root=await mkdtemp(join(tmpdir(),"aivora-canonical-voice-av-"));
 const project=join(root,"project");
 const empty:TimelineDocument={version:1,frameRate:rate,width:1280,height:720,audioMode:"tracks",tracks:[]};
 let repo=createProject(project,{title:"Canonical mono AV",timeline:empty},validateMcpTimeline);
 let closed=false;
 try {
  const inputs={picture:join(root,"picture.mp4"),voice:join(root,"mono-voice-marker.wav"),amb:join(root,"stereo-ambience-marker.wav")};
  video(inputs.picture);
  wav(inputs.voice,signalPcm(48000,1,0x4128f513),24000,1);wav(inputs.amb,signalPcm(96000,2,0x5bd78103),48000,2);
  const picture=await importMedia(inputs.picture,project,tools),voice=await importMedia(inputs.voice,project,tools),amb=await importMedia(inputs.amb,project,tools);
  const assets=[picture,voice,amb];
  for(const [i,a] of assets.entries()){
   expect(a.relativePath).toBe("media/"+a.sha256+".media");
   repo.execute({expectedRevision:repo.snapshot().revision,operationId:"asset-"+i,command:{type:"addAsset",asset:a}});
  }
  const assetPath=(id:string)=>repo.resolveAssetPath(id);
  expect(await repo.verifyAssets()).toEqual([]);
  expect(voice.probe.audio).toMatchObject({sampleRate:24000,channels:1,startTick:0,durationTick:480000});
  expect(amb.probe.audio).toMatchObject({sampleRate:48000,channels:2,startTick:0,durationTick:480000});
  const priorSrc=await Promise.all(assets.map(a=>readFile(assetPath(a.id)).then(sha)));
  const senderSrc=await Promise.all(Object.values(inputs).map(p=>readFile(p).then(sha)));expect(priorSrc).toEqual(senderSrc);
  const sourceShape={voice:shape(assetPath(voice.id),24000,1,48000,"pcm_s16le"),amb:shape(assetPath(amb.id),48000,2,96000,"pcm_s16le")};
  let pos=0;
  const pictureTrack={id:"V1",kind:"video" as const,clips:pictureRanges.map(([start,end],i)=>{
   const c={id:"picture"+i,assetId:picture.id,sourceInTick:start*ft,sourceOutTick:end*ft,timelineStartTick:pos*ft};pos+=end-start;return c;
  })};
  const timelineFor=(v:Piece[],a:Piece[]):TimelineDocument=>({...empty,tracks:[pictureTrack,
    ...v.length?[{id:"A1",kind:"audio" as const,clips:v.map((p,i)=>audioClip(voice,p,"voice-"+i,"dialogue"))}]:[],
    ...a.length?[{id:"A2",kind:"audio" as const,clips:a.map((p,i)=>audioClip(amb,p,"amb-"+i,"ambience"))}]:[]
  ]});
  const refs:Buffer[]=[];
  for(const [i,doc] of [timelineFor([{source:0,length:sourceCanonical,start:0}],[]),timelineFor([],[{source:0,length:sourceCanonical,start:0}])].entries()){
   const refPath=join(root,"ref-"+i+".wav");await renderPcm(compileTimeline(doc),assetPath,refPath,tools);
   const ref=decode(refPath);expect(ref.length).toBe(total*8);shape(refPath,48000,2,total,"pcm_f32le");
   expect(ref.subarray(sourceCanonical*8).every(x=>x===0)).toBe(true);refs.push(ref);
  }
  for(let i=0;i<sourceCanonical*8;i+=8)expect(refs[0]!.readUInt32LE(i)).toBe(refs[0]!.readUInt32LE(i+4));
  const outputs:string[]=[];
  for(const c of cases){
   const saved=repo.execute({expectedRevision:repo.snapshot().revision,operationId:"set-"+c.name,command:{type:"replaceTimeline",timeline:timelineFor(c.voice,c.amb)}});
   repo.close();repo=openProject(project,validateMcpTimeline);expect(repo.snapshot()).toEqual(saved);
   const plan=compileTimeline(repo.snapshot().timeline);expect(plan.totalFrames).toBe(64);expect(plan.totalAudioSamples48k).toBe(total);
   const dest=join(root,"relocated # 中文 "+c.name);await mkdir(dest);
   const opts={name:"正常配音兼容验证",revision:saved.revision,purpose:"production" as const};
   const av=await exportKdenliveExactAvStemPackage(plan,assetPath,join(dest,"package"),tools,opts);
   expect(av).toMatchObject({receivingClient:"not-tested",proxyCount:3,stemCount:2});
   const manifest=JSON.parse(await readFile(av.manifestPath,"utf8")) as Manifest;
   expect(manifest.schema).toBe("aivora-kdenlive-exact-av-stems-v2");
   expect(manifest.audio.normalizationMode).toBe("aivora-source-audio-48k-stereo-before-trim");
   const originalMeta=JSON.parse(await readFile(join(av.originalPackagePath,"manifest.json"),"utf8")) as {media:Inventory[];plan:RenderPlan};
   expect(originalMeta.plan).toEqual(plan);expect(originalMeta.media).toHaveLength(3);expect(await readdir(join(av.originalPackagePath,"media"))).toHaveLength(3);
   expect(originalMeta.media.every(m=>m.path.endsWith(".media"))).toBe(true);
   expect(originalMeta.media.map(m=>m.sha256).sort()).toEqual([...priorSrc].sort());
   expect(av.originalMediaBytes).toBe(originalMeta.media.reduce((n,m)=>n+m.byteLength,0));
   const om=await readFile(join(av.originalPackagePath,"manifest.json")),ot=await readFile(join(av.originalPackagePath,"timeline.otio"));
   const ordinary=await exportOtioPackage(plan,assetPath,join(root,"plain-"+c.name),tools,opts);
   expect(await readFile(ordinary.manifestPath)).toEqual(om);expect(await readFile(ordinary.timelinePath)).toEqual(ot);
   expect((await verifyOtioPackage(ordinary.directory)).mediaCount).toBe(3);expect(manifest.originalManifestSha256).toBe(sha(om));expect(manifest.originalTimelineSha256).toBe(sha(ot));
   const sourceEvidence=[voice,amb].map((a,i)=>({assetId:a.id,originalPath:"original/"+a.relativePath,originalSha256:a.sha256,
    native:{codec:"pcm_s16le",sampleRate:i===0?24000:48000,channels:i===0?1:2,startSample:0,sampleCount:i===0?48000:96000,
     timeBase:i===0?"1/24000":"1/48000",durationTick:480000},
    canonical:{sampleRate:48000,channels:2,startSample:0,sampleCount:96000}}));
   expect(manifest.audio.sources).toEqual(sourceEvidence);
   expect(manifest.occurrences).toHaveLength(3);
   let at=0;
   for(const [i,p] of manifest.occurrences.entries()){
    const [start,end]=pictureRanges[i]!;
    expect(p).toMatchObject({assetId:picture.id,clipId:"picture"+i,originalPath:"original/"+picture.relativePath,originalSha256:picture.sha256,
      sourceInFrame:start,sourceOutFrameExclusive:end,timelineStartFrame:at,frameCount:end-start});
    expect(p.presentation.startPts).toBe(0);expect(p.presentation.frameCount).toBe(end-start);
    expect(p.presentation.durationTs).toBe(p.presentation.frameDurationTs*(end-start));at+=end-start;
    expect(frameIds(join(av.directory,p.path))).toEqual(Array.from({length:end-start},(_,j)=>start+j));
    expect(sha(await readFile(join(av.directory,p.path)))).toBe(p.sha256);
   }
   const timeline=JSON.parse(await readFile(av.timelinePath,"utf8"));
   expect(timeline.tracks.children.map((t:{name:string;kind:string;children:unknown[]})=>[t.name,t.kind,t.children.length])).toEqual([["V1","Video",3],["A1","Audio",1],["A2","Audio",1]]);
   const expectedTracks=[expectedTrack(refs[0]!,c.voice),expectedTrack(refs[1]!,c.amb)];
   const stemInfo=[];
   for(const [i,s] of manifest.audio.stems.entries()){
    const track=i===0?"A1":"A2",asset=i===0?voice:amb,step=i===0?10:5;
    const clip=timeline.tracks.children[i+1].children[0];
    expect(s.trackId).toBe(track);expect(clip.media_references.DEFAULT_MEDIA.target_url).toBe(s.path);
    expect(clip.source_range).toMatchObject({start_time:{rate:240000,value:0},duration:{rate:240000,value:tick(total)}});
    expect(s.spans).toEqual((i===0?c.voice:c.amb).map((p,j)=>({
      clipId:(i===0?"voice-":"amb-")+j,assetId:asset.id,originalPath:"original/"+asset.relativePath,originalSha256:asset.sha256,
      sourceInTick:tick(p.source),sourceOutTick:tick(p.source+p.length),timelineStartTick:tick(p.start),timelineEndTick:tick(p.start+p.length),
      sourceInCanonicalSample48k:p.source,sourceOutCanonicalSample48kExclusive:p.source+p.length,timelineStartSample48k:p.start,timelineEndSample48kExclusive:p.start+p.length,
      sourceInNativeSampleCoordinate:{numerator:tick(p.source),denominator:step},sourceOutNativeSampleCoordinateExclusive:{numerator:tick(p.source+p.length),denominator:step}
    })));
    const expected=expectedTracks[i]!,file=join(av.directory,s.path),actual=decode(file);
    shape(file,48000,2,total,"pcm_f32le");expect(differences(actual,expected)).toEqual({bits:0,numeric:0,max:0,first:null});
    expect(s.decoded).toEqual({codec:"pcm_f32le",sampleRate:48000,channels:2,startSample:0,sampleCount:total,orderedPcmF32Sha256:sha(expected)});
    expect(sha(await readFile(file))).toBe(s.sha256);expect((await stat(file)).size).toBe(s.byteLength);
    await writeFile(join(dest,"expected-"+track+".f32le"),expected);await writeFile(join(dest,"actual-"+track+".f32le"),actual);
    await writeFile(join(dest,"canonical-"+track+".f32le"),refs[i]!);
    stemInfo.push({trackId:track,path:s.path,sha256:s.sha256,byteLength:s.byteLength,f32leSha256:sha(actual),sampleCount:total,canonicalSha256:sha(refs[i]!)});
   }
   const expectedM=mix(expectedTracks[0]!,expectedTracks[1]!);
   const masterPath=join(root,"master-"+c.name+".wav");await renderPcm(plan,assetPath,masterPath,tools);
   const actualM=decode(masterPath);expect(differences(actualM,expectedM)).toEqual({bits:0,numeric:0,max:0,first:null});
   let peak=0;for(let i=0;i<expectedM.length;i+=4)peak=Math.max(peak,Math.abs(expectedM.readFloatLE(i)));expect(peak).toBeLessThan(1);
   await writeFile(join(dest,"expected-mix.f32le"),expectedM);await writeFile(join(dest,"actual-original-master.f32le"),actualM);
   const spans=plan.audioSpans.map(s=>({trackId:s.trackId,assetId:s.assetId,start:s.timelineStartTick/5,end:s.timelineEndTick/5,source:s.sourceInTick/5,clipId:s.clipId}));
   expect(spans[1]!.source).toBeGreaterThan(48000); // canonical trim above native sample count, but within normalized source
   await writeFile(join(dest,"expected.json"),JSON.stringify({case:c.name,width:1280,height:720,rate:30,frames:64,pictureIds,pictureRanges,sampleRate:48000,channels:2,totalSamples:total,spans,sourceShape,sourceEvidence,
    managed:assets.map(a=>({assetId:a.id,path:a.relativePath,sha256:a.sha256,bytes:a.byteLength})),originalManifestSha256:sha(om),originalTimelineSha256:sha(ot),
    receiverManifestSha256:sha(await readFile(av.manifestPath)),receiverTimelineSha256:sha(await readFile(av.timelinePath)),stemInfo,
    expectedMixF32Sha256:sha(expectedM),actualOriginalMasterF32Sha256:sha(actualM),peakAbsFloat:peak,
    nativePcm24MaxAbsErrorLSB:2,limitation:"Synthetic mono canonical source normalization, two whole-track float stems; exact native sample order and PCM24 numeric tolerance only, not arbitrary float bit-level or clip-level native edits."},null,2));
   expect(await verifyKdenliveExactAvStemPackage(av.directory)).toMatchObject({stemCount:2,proxyCount:3});
   await expect(verifyKdenliveExactVideoPackage(av.directory)).rejects.toThrow("清单格式");
   expect(repo.snapshot()).toEqual(saved);expect(await repo.verifyAssets()).toEqual([]);expect(await Promise.all(assets.map(a=>readFile(assetPath(a.id)).then(sha)))).toEqual(priorSrc);
   outputs.push(dest);
  }
  const plan=compileTimeline(repo.snapshot().timeline),opts={name:"正常配音兼容验证",revision:repo.snapshot().revision,purpose:"production" as const};
  for(const [label,hz,channels,codec] of [["24k-stereo",24000,2,"pcm_s16le"],["44k-mono",44100,1,"pcm_s16le"],["24k-float",24000,1,"pcm_f32le"]] as const){
   const rejectedSource=join(root,label+".wav");ff(["-i",inputs.voice,"-ar",String(hz),"-ac",String(channels),"-c:a",codec,rejectedSource]);
   const out=join(root,"reject-"+label);
   await expect(exportKdenliveExactAvStemPackage(plan,id=>id===voice.id?rejectedSource:assetPath(id),out,tools,opts)).rejects.toThrow("PCM");
   await expect(stat(out)).rejects.toMatchObject({code:"ENOENT"});
  }
  const old=join(outputs[0]!,"package"),oldManifest=await readFile(join(old,"manifest.json"));
  const cancel=new AbortController(),out=join(root,"cancel-second"),stemDir=join(out,"stems");
  let done=false;
  const work=exportKdenliveExactAvStemPackage(plan,assetPath,out,tools,opts,cancel.signal).then(()=>({error:undefined}),error=>({error})).finally(()=>{done=true;});
  const deadline=Date.now()+30000;let witness:{firstBytes:number;secondStagingBytes:number}|undefined;
  async function fileStat(path:string){try{return await stat(path);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw error;}}
  while(!done&&Date.now()<deadline){
   const first=await fileStat(join(stemDir,"000001.wav"));
   if(first&&first.size>0&&!await fileStat(join(stemDir,"000002.wav"))){
    const entries=await readdir(stemDir).catch((error:NodeJS.ErrnoException)=>{if(error.code==="ENOENT")return [];throw error;});
    for(const entry of entries.filter(x=>x.startsWith(".aivora-media-"))){
     const staged=await fileStat(join(stemDir,entry,"output.wav"));
     // The first publication is a hardlink to its own staging output. Require a
     // distinct identity so a lingering first staging link cannot satisfy this test.
     if(staged&&staged.size>0&&(first.ino!==staged.ino||first.dev!==staged.dev)&&!await fileStat(join(stemDir,"000002.wav"))){
      witness={firstBytes:first.size,secondStagingBytes:staged.size};cancel.abort();break;
     }
    }
   }
   if(witness)break;await new Promise(r=>setTimeout(r,1));
  }
  if(!done&&!witness)cancel.abort();
  const cancelled=await work;expect(witness).toBeDefined();expect(cancelled.error).toBeTruthy();expect(cancel.signal.aborted).toBe(true);
  expect(String(cancelled.error)).toMatch(/取消|abort/i);await expect(stat(out)).rejects.toMatchObject({code:"ENOENT"});
  expect(await readFile(join(old,"manifest.json"))).toEqual(oldManifest);expect(await verifyKdenliveExactAvStemPackage(old)).toMatchObject({stemCount:2,proxyCount:3});
  expect(await repo.verifyAssets()).toEqual([]);expect(await Promise.all(assets.map(a=>readFile(assetPath(a.id)).then(sha)))).toEqual(priorSrc);
  const report={witness,originalPackageUnchanged:true,sourceBytesUnchanged:true,cancelled:String(cancelled.error),rejectedFormats:["24k-stereo","44k-mono","24k-float"]};
  console.log("Actual second stem cancellation",JSON.stringify(report));
  const evidence=process.env.AIVORA_F11_VOICE_API_EVIDENCE;
  if(evidence)await writeFile(join(evidence,"cancellation-evidence.json"),JSON.stringify(report,null,2));
  const tamper=join(root,"tampered");await cp(old,tamper,{recursive:true});
  const tm=join(tamper,"manifest.json"),bad=JSON.parse(await readFile(tm,"utf8")) as Manifest;bad.audio.sources[0]!.canonical.sampleCount--;
  await writeFile(tm,JSON.stringify(bad,null,2)+"\n");await expect(verifyKdenliveExactAvStemPackage(tamper)).rejects.toThrow("音轨证据");
  const badSpan=JSON.parse(oldManifest.toString()) as Manifest;badSpan.audio.stems[0]!.spans[0]!.sourceInNativeSampleCoordinate.denominator=5;
  await writeFile(tm,JSON.stringify(badSpan,null,2)+"\n");await expect(verifyKdenliveExactAvStemPackage(tamper)).rejects.toThrow("音轨证据");
  const badSchema=JSON.parse(oldManifest.toString()) as Manifest;badSchema.schema="aivora-kdenlive-exact-av-stems-v1";
  await writeFile(tm,JSON.stringify(badSchema,null,2)+"\n");await expect(verifyKdenliveExactAvStemPackage(tamper)).rejects.toThrow();
  // Real desktop audio edit path: native -> mixed, each picture explicitly
  // muted/replaced by the author, then independent tracks; never coerce to tracks.
  const offGrid=cases[1]!;
  let mixed=asMixed({...empty,audioMode:"native",tracks:[pictureTrack]});
  for(const [i,clip] of pictureTrack.clips.entries())mixed=setVideoAudio(mixed,"V1",clip.id,{participation:i===0?"mute":"replace",gain:1});
  for(const track of timelineFor(offGrid.voice,offGrid.amb).tracks.filter(t=>t.kind==="audio")){
   for(const clip of track.clips)mixed=appendAudioClip(asMixed(mixed),track.id,clip);
  }
  const mixedSaved=repo.execute({expectedRevision:repo.snapshot().revision,operationId:"independent-mixed",command:{type:"replaceTimeline",timeline:mixed}});
  repo.close();repo=openProject(project,validateMcpTimeline);expect(repo.snapshot()).toEqual(mixedSaved);
  const mixedPlan=compileTimeline(repo.snapshot().timeline);expect(mixedPlan.audioMode).toBe("mixed");
  expect(mixedPlan.videoSpans.every(v=>v.nativeAudio===undefined)).toBe(true);
  expect(picture.probe.audio).toBeUndefined();expect(mixedPlan.totalAudioSamples48k).toBe(total);
  const mixedOpts={...opts,revision:mixedSaved.revision};
  const input={plan:mixedPlan,resolveMedia:assetPath,tools,options:mixedOpts,assets:mixedSaved.assets,signal:new AbortController().signal};
  const plainReceipt=await exportHandoff({...input,format:"otio",outputPath:join(root,"mixed-ordinary")});
  const avReceipt=await exportHandoff({...input,format:"kdenlive",outputPath:join(root,"mixed-av")});
  expect(plainReceipt?.format).toBe("otio");expect(avReceipt?.format).toBe("kdenlive");
  if(plainReceipt?.format!=="otio"||avReceipt?.format!=="kdenlive")throw Error("Missing real handoff receipts");
  const mixedOrdinary=plainReceipt.result,mixedAv=avReceipt.result;
  expect(mixedAv).toMatchObject({proxyCount:3,stemCount:2,stemBytes:expect.any(Number)});
  const pre=new AbortController();pre.abort();
  const prePath=join(root,"mixed-cancel-before-export");
  expect(await exportHandoff({...input,format:"kdenlive",outputPath:prePath,signal:pre.signal})).toBeUndefined();
  await expect(stat(prePath)).rejects.toMatchObject({code:"ENOENT"});
  await expect(exportHandoff({...input,format:"kdenlive",outputPath:mixedAv.directory,signal:pre.signal})).rejects.toThrow("输出目录仍存在");
  expect(await verifyKdenliveExactAvStemPackage(mixedAv.directory)).toMatchObject({stemCount:2,proxyCount:3});
  const mixedOriginal=JSON.parse(await readFile(join(mixedAv.originalPackagePath,"manifest.json"),"utf8"));
  expect(mixedOriginal.plan).toEqual(mixedPlan);
  expect(await readFile(mixedOrdinary.manifestPath)).toEqual(await readFile(join(mixedAv.originalPackagePath,"manifest.json")));
  expect(await readFile(mixedOrdinary.timelinePath)).toEqual(await readFile(join(mixedAv.originalPackagePath,"timeline.otio")));
  const mixedManifest=JSON.parse(await readFile(mixedAv.manifestPath,"utf8")) as Manifest;
  expect(mixedManifest.schema).toBe("aivora-kdenlive-exact-av-stems-v2");
  expect(mixedManifest.occurrences.flatMap(p=>frameIds(join(mixedAv.directory,p.path)))).toEqual(pictureIds);
  const mixedStems=mixedManifest.audio.stems.map(stem=>decode(join(mixedAv.directory,stem.path)));
  const mixedExpected=[expectedTrack(refs[0]!,offGrid.voice),expectedTrack(refs[1]!,offGrid.amb)];
  expect(mixedStems).toEqual(mixedExpected);
  const mixedMaster=join(root,"mixed-master.wav");await renderPcm(mixedPlan,assetPath,mixedMaster,tools);
  expect(decode(mixedMaster)).toEqual(mix(mixedStems[0]!,mixedStems[1]!));
  expect(decode(mixedMaster)).toEqual(mix(mixedExpected[0]!,mixedExpected[1]!));
  const participatingPlan=compileTimeline(setVideoAudio(mixed,"V1",pictureTrack.clips[0]!.id,{participation:"clean-ambient",gain:1}));
  expect(participatingPlan.videoSpans[0]!.nativeAudio).toBeDefined();
  const rejectedVideo=join(root,"actual-audio-stream.mp4");
  ff(["-i",inputs.picture,"-f","lavfi","-i","anullsrc=r=48000:cl=stereo","-map","0:v:0","-map","1:a:0","-c:v","copy","-c:a","aac","-shortest",rejectedVideo]);
  for(const [label,invalid,resolver] of [["participating",participatingPlan,assetPath],["video-native-stream",mixedPlan,(id:string)=>id===picture.id?rejectedVideo:assetPath(id)]] as const){
   const plainOut=join(root,"reject-mixed-ordinary-"+label),compatOut=join(root,"reject-mixed-av-"+label);
   await expect(exportOtioPackage(invalid,resolver,plainOut,tools,mixedOpts)).rejects.toThrow(/参与原声|实际无音轨/);
   await expect(exportKdenliveExactAvStemPackage(invalid,resolver,compatOut,tools,mixedOpts)).rejects.toThrow(/原声混合|实际无音轨/);
   await expect(stat(plainOut)).rejects.toMatchObject({code:"ENOENT"});await expect(stat(compatOut)).rejects.toMatchObject({code:"ENOENT"});
  }
  expect(repo.snapshot()).toEqual(mixedSaved);expect(await repo.verifyAssets()).toEqual([]);
  expect(await Promise.all(assets.map(a=>readFile(assetPath(a.id)).then(sha)))).toEqual(priorSrc);
  expect(await Promise.all(Object.values(inputs).map(p=>readFile(p).then(sha)))).toEqual(senderSrc);
  repo.close();closed=true;
  await rename(join(project,"media"),join(project,"media.offline"));
  expect(await verifyOtioPackage(mixedOrdinary.directory)).toMatchObject({mediaCount:3});
  expect(await verifyKdenliveExactAvStemPackage(mixedAv.directory)).toMatchObject({stemCount:2,proxyCount:3});
  for(const [i,dest] of outputs.entries()){
   expect(await verifyKdenliveExactAvStemPackage(join(dest,"package"))).toMatchObject({stemCount:2,proxyCount:3});
   expect((await verifyOtioPackage(join(dest,"package/original"))).mediaCount).toBe(3);
   if(evidence){const target=join(evidence,cases[i]!.name);await cp(dest,target,{recursive:true,force:false,errorOnExist:true});
    expect(await verifyKdenliveExactAvStemPackage(join(target,"package"))).toMatchObject({stemCount:2,proxyCount:3});}
  }
 }finally{if(!closed)repo.close();await rm(root,{recursive:true,force:true});}
},120000);
