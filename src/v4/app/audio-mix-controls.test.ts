import {it,expect} from "vitest";
import {mkdtemp,readFile,rm,stat} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {createProject,type ProjectCommand} from "../core";
import {validateMcpTimeline} from "../mcp/scope";
import {compileTimeline,compileDialogueDucking,type TimelineDocument} from "../timeline";
import {importMedia,renderPcm,renderIndependentStem} from "../media";
import {exportOtioPackage} from "../delivery";
import {exportKdenliveExactAvStemPackage} from "../delivery/kdenlive-exact";
import {compileVoiceTracks,assertAppliedSubtitleVoices,type SubtitleDocument} from "../subtitles";
import {prepareOutline} from "../ui/outline-draft";
import {proposeDirector} from "../director";
import {prepareProductionComposition} from "./production-composition";
import type {WorkerEvent,WorkerRequest,WorkerResponse,WorkerEnvelope,RevisionEdit} from "./contracts";

const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
const rate={num:30,den:1},tick=(seconds:number)=>seconds*240000;
const empty:TimelineDocument={version:1,width:320,height:180,frameRate:rate,audioMode:"mixed",tracks:[]};
function ff(args:string[],input?:Buffer){const r=spawnSync(tools.ffmpegPath,["-v","error","-nostdin","-threads","1","-filter_threads","1",...args],{input,maxBuffer:12*1024*1024,windowsHide:true});if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;}
const pcm=(path:string)=>ff(["-i",path,"-map","0:a:0","-c:a","pcm_f32le","-f","f32le","-"]);
const font=resolve("resources/fonts/NotoSansCJK-Regular.ttc");
async function transport(){
 let listener!:(event:{data:WorkerEnvelope})=>void,answer!:(r:WorkerEvent)=>void;
 const saved=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof listener)=>{listener=fn;},postMessage:(r:WorkerEvent)=>{if(!("ready" in r))answer(r);}}});
 try{await import("./worker");}finally{if(saved)Object.defineProperty(process,"parentPort",saved);else Reflect.deleteProperty(process,"parentPort");}
 return (request:WorkerRequest)=>new Promise<WorkerResponse>((resolve,reject)=>{const id=randomUUID();answer=r=>{if("ready" in r||r.id!==id)reject(Error("Unexpected reply"));else if(r.ok)resolve(r.response);else reject(Error(r.error));};listener({data:{id,request}});});
}
async function setup(root:string){
 const dir=join(root,"project"),script="甲：先走。\n乙：再见。";
 const repo=createProject(dir,{title:"ordinary independent audio mix",scriptText:script,episodes:[{id:"e",title:"第一集"}],timeline:empty},validateMcpTimeline);
 const run=(command:ProjectCommand<TimelineDocument>)=>repo.execute({expectedRevision:repo.snapshot().revision,operationId:randomUUID(),command});
 async function managed(name:string,seconds:number,level:number){
  // Deterministic diagnostic PCM, not speech/music.
  const path=join(root,name),raw=Buffer.alloc(seconds*48000*4);
  for(let i=0;i<raw.length;i+=2)raw.writeInt16LE(level,i);
  ff(["-f","s16le","-ar","48000","-ac","2","-i","pipe:0","-c:a","pcm_s16le",path],raw);
  const asset=await importMedia(path,dir,tools);run({type:"addAsset",asset});return {asset,path};
 }
 try{
  const source=join(root,"picture.mp4");ff(["-f","lavfi","-i","testsrc2=s=320x180:r=30:d=2","-an","-c:v","libx264","-pix_fmt","yuv420p",source]);
  const video=await importMedia(source,dir,tools);run({type:"addAsset",asset:video});
  const a=await managed("a.wav",.5,8192),b=await managed("b.wav",.5,16384),bed=await managed("bed.wav",2,4096),voice=await managed("voice.wav",.5,2048);
  const scriptRevision=repo.snapshot().film.scriptRevision,outline=prepareOutline(script,scriptRevision,"e",randomUUID);run({type:"setFilmOutline",outline});
  const proposal=proposeDirector(outline,{id:"p",frameRate:rate});run({type:"addDirectorProposal",proposal});run({type:"adoptDirectorProposal",proposalId:proposal.id});
  const common={assetId:video.id,scriptRevision,outlineId:outline.id,proposalId:proposal.id,referenceCandidateIds:[],sourceInTick:0,sourceOutTick:tick(2)};
  const takes=proposal.shots.map((shot,i)=>({...common,id:"take"+i,shotId:shot.id}));for(const take of takes)run({type:"addShotTake",take});
  const picture:TimelineDocument={...empty,tracks:[{id:"v",kind:"video",clips:takes.map((take,i)=>({id:"shot"+i,shotId:take.shotId,takeId:take.id,assetId:video.id,sourceInTick:0,sourceOutTick:tick(2),timelineStartTick:tick(2*i),audio:{participation:"mute"}}))},
   {id:"effects",kind:"audio",clips:[{id:"clip-a",assetId:a.asset.id,sourceInTick:0,sourceOutTick:tick(.5),timelineStartTick:0,audioRole:"sfx",gain:.5},
    {id:"clip-b",assetId:b.asset.id,sourceInTick:0,sourceOutTick:tick(.5),timelineStartTick:tick(1),audioRole:"sfx",gain:.75}]},
   {id:"bed",kind:"audio",clips:[{id:"clip-bed",assetId:bed.asset.id,sourceInTick:0,sourceOutTick:tick(2),timelineStartTick:tick(.25),audioRole:"ambience",gain:.5}]},
   {id:"first-dialogue",kind:"audio",clips:[{id:"first-line",assetId:voice.asset.id,sourceInTick:0,sourceOutTick:tick(.5),timelineStartTick:tick(1.5),audioRole:"dialogue",gain:1}]}]};
  for(const take of takes)run({type:"adoptShotTake",takeId:take.id,timeline:picture});
  const first=proposal.shots[0]!.lines[0]!,line=proposal.shots[1]!.lines[0]!;
  const doc:SubtitleDocument={version:1,language:"zh-CN",lines:[
   {id:"first-caption",beatId:first.beatId,shotId:takes[0]!.shotId,takeId:takes[0]!.id,originClipId:"shot0",videoAssetId:video.id,sourceInTick:tick(1.5),sourceOutTick:tick(2),sourceText:first.text,
    variants:[{language:"zh-CN",text:first.text,revision:0,manual:true}]},
   {id:"voice-line",beatId:line.beatId,shotId:proposal.shots[1]!.id,takeId:takes[1]!.id,originClipId:"shot1",videoAssetId:video.id,sourceInTick:tick(.5),sourceOutTick:tick(1.5),sourceText:line.text,
   variants:[{language:"zh-CN",text:line.text,revision:0,manual:true,voice:{assetId:voice.asset.id,sourceInTick:0,sourceOutTick:tick(.5)}}]}]};
  run({type:"setEpisodeSubtitles",episodeId:"e",document:doc});
  const timeline={...picture,tracks:[...picture.tracks,...compileVoiceTracks(doc,compileTimeline(picture),repo.snapshot().assets)]};
  run({type:"replaceTimeline",timeline});
  assertAppliedSubtitleVoices(timeline,doc,repo.snapshot().assets);
  const originals=[{asset:video,path:source},a,b,bed,voice];
  return {dir,doc,originals,a};
 }finally{repo.close();}
}
function expectedPcm(aGain:number,bGain:number){
 const data=Buffer.alloc(192000*8);
 for(let i=0;i<192000;i++){
  let sample=0;
  if(i<24000)sample+=.25*aGain;
  if(i>=48000&&i<72000)sample+=.5*bGain;
  if(i>=12000&&i<108000)sample+=.125*.5;
  if(i>=72000&&i<96000)sample+=.0625;
  if(i>=120000&&i<144000)sample+=.0625;
  data.writeFloatLE(sample,i*8);data.writeFloatLE(sample,i*8+4);
 }
 return data;
}
it("real ordinary clip/track gains and mute persist through Worker, mix, Undo and reopen while derived voice remains bound",async()=>{
 const root=await mkdtemp(join(tmpdir(),"aivora-audio-mix-")),oldFont=process.env.AIVORA_V4_SUBTITLE_FONT;
 process.env.AIVORA_V4_SUBTITLE_FONT=font;
 const send=await transport();
 try{
  const fixture=await setup(root);let s=(await send({kind:"open",directory:fixture.dir}) as Extract<WorkerResponse,{kind:"project"}>).snapshot;
  const scope=()=>({projectId:s.project.id,revision:s.revision});
  const edit=async(edit:RevisionEdit)=>{const r=await send({kind:"edit",...scope(),edit,operationId:randomUUID()});if(r.kind!=="project")throw Error("Expected project");s=r.snapshot;};
  const rejected=async(edit:RevisionEdit,reason:RegExp)=>{const old=s;await expect(send({kind:"edit",...scope(),edit,operationId:randomUUID()})).rejects.toThrow(reason);
   expect((await send({kind:"snapshot"}) as Extract<WorkerResponse,{kind:"project"}>).snapshot).toEqual(old);};
  const track=(id:string)=>s.timeline.tracks.find(t=>t.id===id)!,effect=()=>track("effects");
  const resolveMedia=(id:string)=>join(fixture.dir,s.assets.find(a=>a.id===id)!.relativePath);
  const original=s,oldBed=track("bed"),oldVoice=track("subtitle-voice:voice-line");
  // Sound and captions are separate contracts. Reproduce the original missing
  // first subtitle against both audible lines, then mute only the first voice.
  const partial={...fixture.doc,lines:fixture.doc.lines.slice(1)};
  expect(()=>prepareProductionComposition({...s,production:{...s.production,subtitleDocuments:[{episodeId:"e",document:partial}]}},
   {delivery:true,validateAppliedVoice:true,subtitleFontPath:font})).toThrow(/对白缺少对应字幕/);
  await edit({type:"setAudioTrackMuted",trackId:"first-dialogue",muted:true});
  const noFirst=join(root,"no-first.mp4");
  await expect(send({kind:"export",...scope(),outputPath:noFirst})).rejects.toThrow(/对白.*first-caption.*没有实际参与/);
  await expect(stat(noFirst)).rejects.toMatchObject({code:"ENOENT"});
  await edit({type:"undo"});expect(s.timeline).toEqual(original.timeline);
  const sourceBytes=await Promise.all(fixture.originals.map(({path})=>readFile(path)));
  let i=0;
  const check=async(a:number,b:number)=>{const p=join(root,`mix-${i++}.wav`);const plan=compileTimeline(s.timeline);assertAppliedSubtitleVoices(s.timeline,fixture.doc,s.assets);
   await renderPcm(plan,resolveMedia,p,tools);expect(pcm(p).equals(expectedPcm(a,b))).toBe(true);expect(track("bed")).toEqual(oldBed);expect(track("subtitle-voice:voice-line")).toEqual(oldVoice);
   expect(s.production.subtitleDocuments).toEqual(original.production.subtitleDocuments);expect(track("v")).toEqual(original.timeline.tracks[0]);};
  await check(.5,.75);
  await edit({type:"setAudioGain",trackId:"effects",clipId:"clip-a",gain:.625});await check(.625,.75);
  // Runtime IPC inputs are not protected by TypeScript. Null/missing would
  // otherwise be interpreted as default unity by the document compiler.
  const gainEdit={type:"setAudioGain" as const,trackId:"effects",clipId:"clip-a"};
  for(const invalid of [gainEdit,{...gainEdit,gain:null},{...gainEdit,gain:NaN},{...gainEdit,gain:".25"}]){
   await rejected(invalid as unknown as RevisionEdit,/音量/);
  }
  expect(effect().clips[0]!.gain).toBe(.625);await check(.625,.75);
  await edit({type:"setAudioClipMuted",trackId:"effects",clipId:"clip-a",muted:true});await check(0,.75);
  await edit({type:"setAudioGain",trackId:"effects",clipId:"clip-a",gain:.375});expect(effect().clips[0]).toMatchObject({gain:.375,muted:true});await check(0,.75);
  await edit({type:"setAudioTrackMuted",trackId:"effects",muted:true});expect(effect().muted).toBe(true);await check(0,0);
  const muted=s;const stem=join(root,"muted-effects.wav");await renderIndependentStem(compileTimeline(s.timeline),"effects",resolveMedia,stem,tools);expect(pcm(stem).every(x=>x===0)).toBe(true);
  // Both real preview and final export use this exact mix. AAC is lossy, so
  // inspect separate interior sample windows (not a bit-equality claim to PCM).
  const preview=join(root,"muted-preview.mp4"),output=join(root,"muted-export.mp4");
  expect((await send({kind:"preview",...scope(),outputPath:preview})).kind).toBe("preview");
  expect((await send({kind:"export",...scope(),outputPath:output})).kind).toBe("export");
  for(const p of [preview,output]){const d=pcm(p);expect(d.readFloatLE(4800*8)).toBeCloseTo(0,3);
   expect(d.readFloatLE(60000*8)).toBeCloseTo(.0625,2);expect(d.readFloatLE(84000*8)).toBeCloseTo(.125,2);
   expect(d.readFloatLE(132000*8)).toBeCloseTo(.0625,2);}
  const portable=await send({kind:"portableDelivery",...scope(),languages:["zh-CN"],outputPath:join(root,"portable")});
  if(portable.kind!=="portableDelivery")throw Error("Expected actual portable delivery");
  const variant=portable.manifest.variants[0]!;
  expect(pcm(join(portable.directory,variant.pcmMix.path)).equals(expectedPcm(0,0))).toBe(true);
  const effects=variant.independentTracks.find(t=>t.trackId==="effects")!;
  expect(pcm(join(portable.directory,effects.wav.path)).every(x=>x===0)).toBe(true);
  // Even with unit authored gain, effective mute cannot be represented by the
  // current editable exporters; no silently audible restore or published file.
  const onlyMute=compileTimeline({...s.timeline,tracks:s.timeline.tracks.map(t=>t.kind==="audio"?{...t,clips:t.clips.map(c=>({...c,gain:1}))}:t)});
  const plain=join(root,"plain"),compat=join(root,"compatible"),opts={name:"mute must not be discarded",revision:s.revision,purpose:"production" as const};
  await expect(exportOtioPackage(onlyMute,resolveMedia,plain,tools,opts)).rejects.toThrow(/静音|增益/);
  await expect(exportKdenliveExactAvStemPackage(onlyMute,resolveMedia,compat,tools,opts)).rejects.toThrow(/单位增益/);
  await expect(stat(plain)).rejects.toMatchObject({code:"ENOENT"});await expect(stat(compat)).rejects.toMatchObject({code:"ENOENT"});
  // Reopen with both mute layers intact, then restore either layer separately.
  await send({kind:"close"});s=(await send({kind:"open",directory:fixture.dir}) as Extract<WorkerResponse,{kind:"project"}>).snapshot;expect(s).toEqual(muted);
  await edit({type:"setAudioTrackMuted",trackId:"effects",muted:false});expect(effect().muted).toBeUndefined();await check(0,.75);
  await edit({type:"setAudioClipMuted",trackId:"effects",clipId:"clip-a",muted:false});expect(effect().clips[0]!.muted).toBeUndefined();await check(.375,.75);
  await edit({type:"undo"});await check(0,.75);await edit({type:"undo"});expect(effect()).toEqual(muted.timeline.tracks.find(t=>t.id==="effects"));await check(0,0);
  await edit({type:"redo"});await edit({type:"redo"});await check(.375,.75);
  // A user may set gain to zero without a mute toggle; restoring mute cannot
  // overwrite this intentional base gain. Negative edits never mutate.
  await edit({type:"setAudioGain",trackId:"effects",clipId:"clip-a",gain:0});
  await edit({type:"setAudioClipMuted",trackId:"effects",clipId:"clip-a",muted:true});
  await edit({type:"setAudioClipMuted",trackId:"effects",clipId:"clip-a",muted:false});expect(effect().clips[0]!.gain).toBe(0);await check(0,.75);
  await edit({type:"setAudioGain",trackId:"effects",clipId:"clip-a",gain:.375});
  await edit({type:"setAudioClipMuted",trackId:"effects",clipId:"clip-a",muted:true});
  await rejected({type:"setAudioGain",trackId:"effects",clipId:"clip-a",gain:NaN},/音量/);
  await rejected({type:"setAudioTrackMuted",trackId:"v",muted:true},/独立音轨/);
  await rejected({type:"setAudioGain",trackId:oldVoice.id,clipId:oldVoice.clips[0]!.id,gain:.75},/字幕派生配音/);
  await rejected({type:"setAudioClipMuted",trackId:oldVoice.id,clipId:oldVoice.clips[0]!.id,muted:true},/字幕派生配音/);
  await rejected({type:"setAudioTrackMuted",trackId:oldVoice.id,muted:true},/字幕派生配音/);
  // Even if an invalid derived mixer flag were introduced outside the Worker,
  // the existing applied-voice compositor gate must not silently accept it.
  for(const invalid of [{...oldVoice,muted:true as const},{...oldVoice,clips:oldVoice.clips.map(c=>({...c,muted:true as const}))}]){
   expect(()=>assertAppliedSubtitleVoices({...s.timeline,tracks:s.timeline.tracks.map(t=>t.id===oldVoice.id?invalid:t)},fixture.doc,s.assets)).toThrow(/重新应用/);
  }

  // Restoration must detect audio now duplicated by a later independent edit.
  await edit({type:"addAudio",assetId:fixture.a.asset.id,timelineStartTick:0,audioRole:"sfx",gain:1});
  await rejected({type:"setAudioClipMuted",trackId:"effects",clipId:"clip-a",muted:false},/重叠重复播放/);
  await edit({type:"undo"});await edit({type:"setAudioClipMuted",trackId:"effects",clipId:"clip-a",muted:false});await check(.375,.75);
  await edit({type:"setAudioTrackMuted",trackId:"effects",muted:true});
  await edit({type:"addAudio",assetId:fixture.a.asset.id,timelineStartTick:0,audioRole:"sfx",gain:1});
  await rejected({type:"setAudioTrackMuted",trackId:"effects",muted:false},/重叠重复播放/);
  await edit({type:"undo"});await edit({type:"setAudioTrackMuted",trackId:"effects",muted:false});

  // Actual picture ripple still uses the protected subtitle voice timing.
  const pictureBefore=s;
  await edit({type:"trim",clipId:"shot0",sourceInTick:tick(.5),sourceOutTick:tick(2)});
  expect(effect()).toEqual(pictureBefore.timeline.tracks.find(t=>t.id==="effects"));expect(track("bed")).toEqual(oldBed);
  expect(track(oldVoice.id).clips[0]).toMatchObject({...oldVoice.clips[0],timelineStartTick:tick(2)});
  assertAppliedSubtitleVoices(s.timeline,fixture.doc,s.assets);
  await edit({type:"undo"});await check(.375,.75);
  expect(s.assets).toEqual(original.assets);
  for(const [n,{asset,path}] of fixture.originals.entries()){expect((await readFile(path)).equals(sourceBytes[n]!)).toBe(true);expect((await readFile(resolveMedia(asset.id))).equals(sourceBytes[n]!)).toBe(true);}
 }finally{await send({kind:"close"}).catch(()=>{});if(oldFont===undefined)delete process.env.AIVORA_V4_SUBTITLE_FONT;else process.env.AIVORA_V4_SUBTITLE_FONT=oldFont;await rm(root,{recursive:true,force:true});}
},120000);

it("validates mute flags and authored gain even while inaudible",()=>{
 const doc:TimelineDocument={...empty,tracks:[{id:"v",kind:"video",clips:[{id:"v1",assetId:"picture",sourceInTick:0,sourceOutTick:240000,timelineStartTick:0,audio:{participation:"mute"}}]},
  {id:"a",kind:"audio",muted:true,clips:[{id:"a1",assetId:"audio",sourceInTick:0,sourceOutTick:240000,timelineStartTick:0,audioRole:"sfx",gain:.23}]}]};
 expect(compileTimeline(doc).audioSpans[0]!.gain).toBe(0);
 const mutedDialogue:TimelineDocument={...doc,dialogueDucking:true,tracks:[doc.tracks[0]!,{...doc.tracks[1]!,clips:[{...doc.tracks[1]!.clips[0]!,audioRole:"dialogue"}]}]};
 expect(compileDialogueDucking(compileTimeline(mutedDialogue))?.ranges).toEqual([]);

 const malformed=structuredClone(doc);(malformed.tracks[1]!.clips[0] as {gain:number}).gain=Infinity;expect(()=>compileTimeline(malformed)).toThrow(/音量/);
 const video=structuredClone(doc);(video.tracks[0] as {muted?:true}).muted=true;expect(()=>compileTimeline(video)).toThrow(/独立音轨/);
 const falseFlag=structuredClone(doc);(falseFlag.tracks[1] as {muted:boolean}).muted=false;expect(()=>compileTimeline(falseFlag)).toThrow(/静音/);
});
