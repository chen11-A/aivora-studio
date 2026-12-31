import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {readFile,writeFile,stat,mkdir,readdir} from "node:fs/promises";
import {join} from "node:path";
import {it,expect} from "vitest";
import {compileSubtitles,exportSrt,parseSrt,type SubtitleDocument,type SubtitleLine} from "../subtitles";
import {compileTimeline,ticksPerFrame,type RenderPlan} from "../timeline";
import {exportKdenliveExactAvStemPackage,verifyKdenliveExactAvStemPackage} from "../delivery/kdenlive-exact";
import {exportMp4,renderPcm} from "../media";
import {digest,exportDeliveryBundle,verifyDeliveryBundle} from "./index";

const P3Q="f779422ba4e57a78a7dc1bbae5e891fb57939779";
const SOURCE_RUN=52828050332;
const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG??"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE??"ffprobe"};
const sha=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
const ff=(path:string,args:string[])=>{
 const r=spawnSync(tools.ffmpegPath,["-v","error","-nostdin","-i",path,...args],{windowsHide:true,maxBuffer:8*1024*1024});
 if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;
};
const decodePcm=(path:string)=>ff(path,["-map","0:a:0","-c:a","pcm_f32le","-f","f32le","-"]);
function frameIds(path:string){
 const raw=ff(path,["-map","0:v:0","-vf","scale=80:40:flags=area,format=gray","-pix_fmt","gray","-f","rawvideo","-threads","1","-"]);
 expect(raw.length).toBe(64*3200);
 return Array.from({length:64},(_,n)=>{
  let id=0;
  for(let b=0;b<8;b++){
   const top=raw[n*3200+800+b*10+5]!,bottom=raw[n*3200+2400+b*10+5]!;
   expect((top<70&&bottom>180)||(top>180&&bottom<70)).toBe(true);
   if(top>128)id|=1<<b;
  }return id;
 });
}
it("actual P3Q portable dual SRT sidecars on the pinned real native B picture/audio plan",async()=>{
 const source=process.env.AIVORA_F11_SRT_SOURCE,evidence=process.env.AIVORA_F11_SRT_EVIDENCE;
 if(!source||!evidence)throw Error("Missing explicitly downloaded source artifact or diagnostic evidence directory");
 const original=join(source,"package","original"),manifest=await readFile(join(original,"manifest.json"));
 expect(sha(manifest)).toBe("a017ddeae0c912635b29fc1e6660511f0bf0a04e1f5b7e208f0bbfc037fbeb03");
 const m=JSON.parse(manifest.toString()) as {revision:number;plan:RenderPlan;media:{assetId:string;path:string;sha256:string;byteLength:number}[]};
 const oldExpected=await readFile(join(source,"expected.json"));expect(sha(oldExpected)).toBe("9ebb390ecb8e9370ad5793bd840dd932c30d9001680fc7c4a4903cc730743c42");
 const old=JSON.parse(oldExpected.toString()) as {pictureIds:number[];totalSamples:number;frames:number};
 const plan=m.plan;const ft=ticksPerFrame(plan.frameRate);
 expect(plan.totalFrames).toBe(64);expect(plan.totalAudioSamples48k).toBe(102400);expect(ft).toBe(8000);
 expect(plan.videoSpans.every(s=>s.nativeAudio===undefined)).toBe(true);
 const assets=m.media.map(x=>({id:x.assetId,sha256:x.sha256,byteLength:x.byteLength}));
 const resolve=(id:string)=>{
  const a=m.media.find(x=>x.assetId===id);if(!a)throw Error("Unknown pinned source asset");
  return join(original,a.path);
 };
 for(const a of assets){expect(sha(await readFile(resolve(a.id)))).toBe(a.sha256);expect((await stat(resolve(a.id))).size).toBe(a.byteLength);}
 const last=plan.videoSpans.find(s=>s.clipId==="picture2")!;
 expect(last).toMatchObject({sourceInTick:20*ft,sourceOutTick:40*ft,timelineStartTick:44*ft,timelineEndTick:64*ft});
 const ranges=[[59,61],[61,63]] as const;
 const texts={"zh-CN":["甲","乙"],"en-US":["EN-A","EN-B"]} as const;
 const lines:SubtitleLine[]=ranges.map(([a,b],i)=>({
  id:"boundary-"+i,beatId:"boundary-beat-"+i,shotId:last.shotId??last.clipId,
  originClipId:last.originClipId??last.clipId,videoAssetId:last.assetId,...(last.takeId?{takeId:last.takeId}:{}),
  sourceInTick:last.sourceInTick+a*ft-last.timelineStartTick,sourceOutTick:last.sourceInTick+b*ft-last.timelineStartTick,
  sourceText:texts["zh-CN"][i]!,variants:[{language:"zh-CN",text:texts["zh-CN"][i]!,revision:0,manual:true},
   {language:"en-US",text:texts["en-US"][i]!,revision:0,manual:true}]
 }));
 // Separate real long media fixture, not a subtitle tail on the old 64-frame project.
 const longRoot=join(evidence,"long-fixture"),longSources=join(longRoot,"sources");await mkdir(longSources,{recursive:true});
 const vpath=join(longSources,"picture.mp4"),apath=join(longSources,"sound.wav");
 function generate(args:string[]){
  const r=spawnSync(tools.ffmpegPath,["-v","error","-nostdin","-threads","1","-filter_threads","1",...args],{maxBuffer:8*1024*1024});
  if(r.status!==0)throw r.error??Error(r.stderr.toString());
 }
 // Genuine 10-second motion/color pattern and a non-musical noise marker.
 generate(["-f","lavfi","-i","testsrc2=s=1280x720:r=24:d=10","-an","-c:v","libx264","-threads","2","-preset","ultrafast","-pix_fmt","yuv420p",vpath]);
 generate(["-f","lavfi","-i","anoisesrc=color=white:amplitude=0.02:sample_rate=48000:duration=10:seed=13","-ac","2","-c:a","pcm_s16le",apath]);
 const tick=240000,end=10*tick,rate={num:24,den:1},lft=ticksPerFrame(rate);
 const lp=compileTimeline({version:1,frameRate:rate,width:1280,height:720,audioMode:"tracks",tracks:[
  {id:"V1",kind:"video",clips:[{id:"picture-long",assetId:"long-picture",sourceInTick:0,sourceOutTick:end,timelineStartTick:0}]},
  {id:"A1",kind:"audio",clips:[{id:"sound-long",assetId:"long-sound",sourceInTick:0,sourceOutTick:end,timelineStartTick:0,gain:1,audioRole:"ambience"}]}
 ]});
 expect(lp.totalFrames).toBe(240);expect(lp.totalAudioSamples48k).toBe(480000);
 const resolveLong=(id:string)=>id==="long-picture"?vpath:id==="long-sound"?apath:(()=>{throw Error("Unexpected asset");})();
 const sourceHashes=[sha(await readFile(vpath)),sha(await readFile(apath))];
 const receiver=await exportKdenliveExactAvStemPackage(lp,resolveLong,join(longRoot,"receiver"),tools,{name:"F11LongControl",revision:1,purpose:"production"});
 expect(await verifyKdenliveExactAvStemPackage(receiver.directory)).toEqual(receiver);
 expect(receiver.proxyCount).toBe(1);expect(receiver.stemCount).toBe(1);
 const timeline=JSON.parse(await readFile(receiver.timelinePath,"utf8")),tm=timeline.tracks.children;
 expect(tm.map((x:{kind:string;children:unknown[]})=>[x.kind,x.children.length])).toEqual([["Video",1],["Audio",1]]);
 const videoRange=tm[0].children[0].source_range.duration;
 const audioRange=tm[1].children[0].source_range.duration;
 expect(videoRange.value/videoRange.rate).toBe(10);expect(audioRange.value/audioRange.rate).toBe(10);
 type ProbeStream={codec_type:string;nb_read_frames?:string;avg_frame_rate?:string;sample_rate?:string;duration_ts?:number;time_base?:string};
 function probe(path:string):ProbeStream[]{
  const r=spawnSync(tools.ffprobePath,["-v","error","-count_frames","-show_streams","-of","json",path],{maxBuffer:8*1024*1024});
  if(r.status!==0)throw r.error??Error(r.stderr.toString());return JSON.parse(r.stdout.toString()).streams;
 }
 const longManifest=JSON.parse(await readFile(receiver.manifestPath,"utf8"));
 const receiverVideo=probe(join(receiver.directory,longManifest.occurrences[0].path));
 expect(receiverVideo).toHaveLength(1);expect(receiverVideo[0]).toMatchObject({nb_read_frames:"240",avg_frame_rate:"24/1"});
 const receiverAudio=probe(join(receiver.directory,longManifest.audio.stems[0].path));
 expect(receiverAudio).toHaveLength(1);expect(receiverAudio[0]).toMatchObject({sample_rate:"48000",duration_ts:480000,time_base:"1/48000"});
 const rendered=join(longRoot,"actual-product-render.mp4"),pcm=join(longRoot,"actual-product-master.wav");
 await exportMp4(lp,resolveLong,rendered,tools);await renderPcm(lp,resolveLong,pcm,tools);
 const renderStreams=probe(rendered),pcmStreams=probe(pcm);
 expect(renderStreams.find(p=>p.codec_type==="video")).toMatchObject({nb_read_frames:"240",avg_frame_rate:"24/1"});
 expect(pcmStreams[0]).toMatchObject({sample_rate:"48000",duration_ts:480000,time_base:"1/48000"});
 expect(decodePcm(pcm)).toEqual(decodePcm(apath));
 expect(decodePcm(join(receiver.directory,longManifest.audio.stems[0].path))).toEqual(decodePcm(pcm));
 expect([sha(await readFile(vpath)),sha(await readFile(apath))]).toEqual(sourceHashes);
 const longRanges=[[15,45],[90,210]] as const;
 const words={"zh-CN":["日出","海港灯塔"],"en-US":["SUNRISE","LIGHTHOUSE"]} as const;
 const linesLong=longRanges.map(([a,b],i)=>({id:"long-"+i,beatId:"long-beat-"+i,shotId:"picture-long",
   originClipId:"picture-long",videoAssetId:"long-picture",sourceInTick:a*lft,sourceOutTick:b*lft,sourceText:words["zh-CN"][i]!,
   variants:(["zh-CN","en-US"] as const).map(language=>({language,text:words[language][i]!,revision:0,manual:true}))}));
 const longRefs=[];
 for(const language of ["zh-CN","en-US"] as const){
  const made=compileSubtitles({version:1,language,lines:linesLong},lp);
  expect(made.issues.filter(x=>x.severity==="error")).toEqual([]);
  const name="long-control-"+language+".srt";const bytes=Buffer.from(exportSrt(made));
  expect(parseSrt(bytes.toString()).map(c=>[Math.ceil(c.startTick/lft),Math.ceil(c.endTick/lft),c.text])).toEqual(longRanges.map(([a,b],i)=>[a,b,words[language][i]]));
  await writeFile(join(evidence,name),bytes);longRefs.push({language,srt:{path:name,sha256:sha(bytes)}});
 }
 const fileHashes:Record<string,string>={};
 for(const n of await readdir(longRoot,{recursive:true})) {
  const p=join(longRoot,n);if((await stat(p)).isFile())fileHashes[n]=sha(await readFile(p));
 }
 await writeFile(join(evidence,"long-control-reference.json"),JSON.stringify({frames:240,fps:24,samples:480000,
  longRanges,longRefs,plan:lp,otioDurations:[videoRange.value/videoRange.rate,audioRange.value/audioRange.rate],
  sourceHashes,receiverVideo,receiverAudio,renderStreams,pcmStreams,fileHashes}));
 console.log(JSON.stringify({longControlActualProduct:true,frames:240,fps:24,samples:480000,receiverAvVerified:true,actualMp4:true,actualPcm:true}));
 const languages=["zh-CN","en-US"] as const;
 const variants=languages.map(language=>{
  const subtitles:SubtitleDocument={version:1,language,lines};
  const compiled=compileSubtitles(subtitles,plan);
  expect(compiled.issues.filter(i=>i.severity==="error")).toEqual([]);
  expect(compiled.cues.map(c=>[c.startTick/ft,c.endTick/ft,c.text])).toEqual(ranges.map(([a,b],i)=>[a,b,texts[language][i]]));
  return {language,subtitles,plan};
 });
 const directory=join(evidence,"p3q-portable");
 const bundle=await exportDeliveryBundle({projectId:"f11-native-srt-proof",episodeId:"synthetic-episode",revision:m.revision,assets,variants},
  resolve,directory,tools);
 expect(await verifyDeliveryBundle(directory,tools,undefined,bundle.manifestDigest)).toEqual(bundle);
 expect(bundle.pictures).toHaveLength(1);expect(bundle.variants).toHaveLength(2);
 expect(frameIds(join(directory,bundle.pictures[0]!.videoOnly.path))).toEqual(old.pictureIds);
 const referenceMix=await readFile(join(source,"expected-mix.f32le"));expect(sha(referenceMix)).toBe("91010dee05f6a8aa57edacfc4f28684d77ff871e895d753fc296fff8f42fb9d8");
 const refStems=await Promise.all(["A1","A2"].map(x=>readFile(join(source,"expected-"+x+".f32le"))));
 const checks=[];
 for(const v of bundle.variants){
  const language=v.language as keyof typeof texts;
  expect(v.pictureId).toBe(bundle.pictures[0]!.id);expect(v.format.frames).toBe(64);expect(v.samples48k).toBe(102400);
  expect(v.planDigest).toBe(digest(plan));expect(v.subtitleCueCount).toBe(2);expect(v.voiceEvidence).toEqual({declaredLines:0,verifiedPlacements:0,spokenContentVerified:false});
  const srt=await readFile(join(directory,v.srt.path));expect(sha(srt)).toBe(v.srt.sha256);
  const ass=await readFile(join(directory,v.ass.path));expect(sha(ass)).toBe(v.ass.sha256);
  const cues=parseSrt(srt.toString("utf8"));
  const frames=cues.map(c=>[Math.ceil(c.startTick/ft),Math.ceil(c.endTick/ft),c.text]);
  expect(frames).toEqual(ranges.map(([a,b],i)=>[a,b,texts[language][i]]));
  expect(decodePcm(join(directory,v.pcmMix.path))).toEqual(referenceMix);
  expect(v.independentTracks.map(t=>t.trackId)).toEqual(["A1","A2"]);
  for(const [i,t] of v.independentTracks.entries())expect(decodePcm(join(directory,t.wav.path))).toEqual(refStems[i]);
  checks.push({language,entry:"F11-"+language,expectedTexts:texts[language],frames,srt:v.srt,srtText:srt.toString("utf8"),ass:v.ass,
   pcm:v.pcmMix,pcmF32Sha256:sha(referenceMix),voiceEvidence:v.voiceEvidence,stemHashes:refStems.map(sha),
   subtitleWarnings:v.subtitleWarnings});
 }
 for(const a of assets)expect(sha(await readFile(resolve(a.id)))).toBe(a.sha256);
 await writeFile(join(evidence,"p3q-subtitle-reference.json"),JSON.stringify({productCommit:P3Q,sourceRun:SOURCE_RUN,
  originalManifestSha256:sha(manifest),sourceAssets:assets,planDigest:digest(plan),pictureIds:old.pictureIds,
  frameRate:30,frames:64,totalSamples:102400,cueRanges:ranges,clearControls:[58,63],lines,checks,
  bundleManifestDigest:bundle.manifestDigest,sharedPicture:bundle.pictures[0],sourceUnchanged:true,
  limitation:"Synthetic short boundary cues; not spoken-language or reading-quality evidence; portable SRT files generated only by actual P3Q APIs."},null,2));
 console.log(JSON.stringify({actualP3qPortable:true,languages:checks.map(x=>x.language),frames:64,samples:102400,sourceCueFrames:ranges,sourceUnchanged:true}));
},300000);
