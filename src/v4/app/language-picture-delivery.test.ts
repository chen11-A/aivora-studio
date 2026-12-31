import {it,expect} from "vitest";
import {mkdtemp,readFile,rm,writeFile,stat,readdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {createProject,type ProjectCommand} from "../core";
import {importMedia,renderPcm} from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {compileVoiceTracks,compileSubtitles,exportSrt,selectSubtitleLanguage,type SubtitleDocument} from "../subtitles";
import {validateMcpTimeline} from "../mcp/scope";
import {languagePictureBasis,type LanguagePictureReview} from "../production/language-picture";
import {verifyDeliveryBundle,validateManifest,digest} from "../delivery-bundle";
import type {WorkerEvent,WorkerEnvelope,WorkerRequest,WorkerResponse} from "./contracts";
const T=240000,tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
function ff(args:string[]){const r=spawnSync(tools.ffmpegPath,["-v","error","-nostdin","-threads","1","-filter_threads","1",...args],{windowsHide:true,maxBuffer:8*1024*1024});if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;}
async function transport(){
 let listener!:(event:{data:WorkerEnvelope})=>void,answer!:(r:WorkerEvent)=>void;
 const saved=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof listener)=>{listener=fn;},postMessage:(r:WorkerEvent)=>{if(!("ready" in r))answer(r);}}});
 try{await import("./worker");}finally{if(saved)Object.defineProperty(process,"parentPort",saved);else Reflect.deleteProperty(process,"parentPort");}
 return (request:WorkerRequest)=>new Promise<WorkerResponse>((resolve,reject)=>{const id=randomUUID();answer=r=>{if("ready" in r||r.id!==id)reject(Error("Unexpected reply"));else if(r.ok)resolve(r.response);else reject(Error(r.error));};listener({data:{id,request}});});
}
it("actual local multilingual export keeps source, neighboring frames, each language's PCM and exact cue times while one reviewed manual picture changes",async()=>{
 const root=await mkdtemp(join(tmpdir(),"aivora-language-picture-")),send=await transport(),directory=join(root,"project");
 const originalPaths=["left","old","right","foreign","wrongsize"].map(n=>join(root,n+".mp4"));
 const oldPath=originalPaths[1]!;
 const remuxPath=join(root,"audio-only.mkv"),sarPath=join(root,"anamorphic.mp4"),rotationPath=join(root,"rotated.mp4"),voiceZh=join(root,"zh.wav"),voiceEn=join(root,"en.wav"),amb=join(root,"ambient.wav");
 try{
  for(const [i,path] of originalPaths.entries())ff(["-f","lavfi","-i",`color=${["blue","lime","yellow","red","red"][i]}:s=${i===4?"32x64":"64x64"}:r=30:d=${i===1?2:1}`,"-f","lavfi","-i",`sine=frequency=${i===3?2600:200}:sample_rate=48000:duration=${i===1?2:1}`,"-c:v","libx264","-pix_fmt","yuv420p","-c:a","aac","-shortest",path]);
  ff(["-i",oldPath,"-f","lavfi","-i","sine=frequency=1900:sample_rate=48000:duration=1","-map","0:v:0","-map","1:a:0","-vf","trim=start_frame=30:end_frame=60,setpts=PTS-STARTPTS,setsar=1","-c:v","ffv1","-c:a","pcm_s16le","-shortest",remuxPath]);
  ff(["-i",originalPaths[3]!,"-vf","setsar=2/1","-an","-c:v","libx264","-pix_fmt","yuv420p",sarPath]);
  ff(["-display_rotation:v:0","90","-i",originalPaths[3]!,"-map","0:v:0","-c","copy",rotationPath]);
  for(const [p,f,d] of [[voiceZh,440,.5],[voiceEn,880,.5],[amb,220,3]] as const)ff(["-f","lavfi","-i",`sine=frequency=${f}:sample_rate=48000:duration=${d}`,"-c:a","pcm_f32le",p]);
  const blank:TimelineDocument={version:1,width:64,height:64,frameRate:{num:30,den:1},audioMode:"mixed",tracks:[]};
  const repo=createProject(directory,{title:"language review",scriptText:"开门。\n走吧。\n回头。",timeline:blank,episodes:[{id:"e",title:"集"}]},validateMcpTimeline);
  const sourceAssets:Awaited<ReturnType<typeof importMedia>>[]=[];
  const allPaths=[...originalPaths,remuxPath,voiceZh,voiceEn,amb,sarPath,rotationPath];
  try{
   const run=(command:ProjectCommand<TimelineDocument>)=>repo.execute({expectedRevision:repo.snapshot().revision,operationId:randomUUID(),command});
   for(const p of allPaths)sourceAssets.push(await importMedia(p,directory,tools));
   const [left,old,right,foreign,wrong,remux,zh,en,bed,sar,rotation]=sourceAssets.map(a=>a!);
   run({type:"addAssets",assets:sourceAssets});
   const scriptRevision=repo.snapshot().film.scriptRevision,outlineId="o",proposalId="p",sceneId="s";
   run({type:"setFilmOutline",outline:{id:outlineId,scriptRevision,scenes:[{id:sceneId,episodeId:"e",title:"屋内"}],entities:[{id:"actor",kind:"character",name:"甲"}],
     beats:[{id:"a",sceneId,kind:"action",text:"开门。",sourceStart:0,sourceEnd:3},{id:"b",sceneId,kind:"dialogue",text:"走吧。",speakerId:"actor",sourceStart:4,sourceEnd:7},{id:"c",sceneId,kind:"action",text:"回头。",sourceStart:8,sourceEnd:11}]}});
   const shots=["a","b","c"].map(id=>({id:"shot-"+id,sceneId,title:id,beatIds:[id],lines:id==="b"?[{beatId:id,speakerId:"actor",text:"走吧。"}]:[],durationTick:T,referenceEntityIds:["actor"]}));
   run({type:"addDirectorProposal",proposal:{id:proposalId,scriptRevision,outlineId,shots}});run({type:"adoptDirectorProposal",proposalId});
   const basis={scriptRevision,outlineId,proposalId,referenceCandidateIds:[],sourceInTick:0,sourceOutTick:T};
   const takes=[{...basis,id:"take-a",shotId:"shot-a",assetId:left!.id},{...basis,id:"take-b",shotId:"shot-b",assetId:old!.id,sourceInTick:T,sourceOutTick:2*T},{...basis,id:"take-c",shotId:"shot-c",assetId:right!.id},
    {...basis,id:"foreign",shotId:"shot-b",assetId:foreign!.id},{...basis,id:"audio-only",shotId:"shot-b",assetId:remux!.id},{...basis,id:"wrongsize",shotId:"shot-b",assetId:wrong!.id},{...basis,id:"anamorphic",shotId:"shot-b",assetId:sar!.id},{...basis,id:"rotation",shotId:"shot-b",assetId:rotation!.id}];
   for(const take of takes)run({type:"addShotTake",take});
   const clips=takes.slice(0,3).map((take,i)=>({id:"clip-"+i,shotId:take.shotId,takeId:take.id,assetId:take.assetId,sourceInTick:take.sourceInTick,sourceOutTick:take.sourceOutTick,timelineStartTick:i*T,audio:{participation:"mute" as const}}));
   const picture:TimelineDocument={...blank,tracks:[{id:"v",kind:"video",clips},{id:"amb",kind:"audio",clips:[{id:"bed",assetId:bed!.id,sourceInTick:0,sourceOutTick:3*T,timelineStartTick:0,audioRole:"ambience",gain:.5}]}]};
   for(const take of takes.slice(0,3))run({type:"adoptShotTake",takeId:take.id,timeline:picture});
   run({type:"setShotLock",shotId:"shot-a",locked:true});run({type:"setShotLock",shotId:"shot-c",locked:true});
   const doc:SubtitleDocument={version:1,language:"zh-CN",lines:[{id:"line",beatId:"b",shotId:"shot-b",takeId:"take-b",originClipId:"clip-1",videoAssetId:old!.id,sourceInTick:T+48000,sourceOutTick:T+168000,sourceText:"走吧。",variants:[{language:"zh-CN",text:"走吧。",revision:1,manual:true,voice:{assetId:zh!.id,sourceInTick:0,sourceOutTick:120000}},{language:"en",text:"Go now.",revision:2,manual:true,voice:{assetId:en!.id,sourceInTick:0,sourceOutTick:120000}}]}]};
   run({type:"setEpisodeSubtitles",episodeId:"e",document:doc});
   run({type:"replaceTimeline",timeline:{...picture,tracks:[...picture.tracks,...compileVoiceTracks(doc,compileTimeline(picture),repo.snapshot().assets)]}});
  }finally{repo.close();}
  const project=(r:WorkerResponse)=>{if(r.kind!=="project")throw Error("Expected project");return r.snapshot;};
  let s=project(await send({kind:"open",directory}));const original=s;
  const scope=()=>({projectId:s.project.id,revision:s.revision}),review=(takeId:string):LanguagePictureReview=>({...languagePictureBasis(s,"en",takeId),manualReviewed:true});
  const inputPaths=sourceAssets.map(a=>join(directory,a.relativePath));
  const inputBytes=await Promise.all(inputPaths.map(p=>readFile(p)));
  const doc=s.production.subtitleDocuments[0]!.document,basePlan=compileTimeline(s.timeline);
  const expected=new Map<string,{pcm:Buffer;srt:string}>();
  const pcm=(p:string)=>ff(["-i",p,"-map","0:a:0","-c:a","pcm_f32le","-f","f32le","-"]);
  for(const language of ["zh-CN","en"]){
   const subtitles=selectSubtitleLanguage(doc,language),voices=compileVoiceTracks(subtitles,basePlan,s.assets);
   const plan=compileTimeline({...s.timeline,tracks:[...s.timeline.tracks.filter(t=>!t.id.startsWith("subtitle-voice:")),...voices]});
   const p=join(root,`expected-${language}.wav`);await renderPcm(plan,id=>join(directory,s.assets.find(a=>a.id===id)!.relativePath),p,tools);
   expected.set(language,{pcm:pcm(p),srt:exportSrt(compileSubtitles(subtitles,plan))});
  }
  console.info("original language PCM and cue baselines prepared");
  const requestReview=review("foreign");
  let num=0;
  const rejection=async(manualPictureReviews:LanguagePictureReview[],message:RegExp,languages=["zh-CN","en"])=>{
   const outputPath=join(root,"rejected-"+(num++));await expect(send({kind:"portableDelivery",...scope(),languages,manualPictureReviews,outputPath})).rejects.toThrow(message);
   await expect(stat(outputPath)).rejects.toMatchObject({code:"ENOENT"});expect((await readdir(root)).filter(name=>name.startsWith(".aivora-bundle-"))).toEqual([]);expect(project(await send({kind:"snapshot"}))).toEqual(s);
  };
  await rejection([{...requestReview,language:"zh-CN"}],/依据已变化/);
  await rejection([requestReview],/不属于本次语种/,["zh-CN"]);
  await rejection([requestReview,requestReview],/重复/);
  await rejection([{...requestReview,voices:[{...requestReview.voices[0]!,sha256:"0".repeat(64)}]}],/依据已变化/);
  await rejection([{...requestReview,revision:requestReview.revision-1}],/依据已变化/);
  await rejection([review("wrongsize")],/尺寸/,["en"]);
  await rejection([review("anamorphic")],/SAR 1:1/,["en"]);
  await rejection([review("rotation")],/旋转|显示矩阵/,["en"]);
  await rejection([review("audio-only")],/仅换音频/,["en"]);
  await writeFile(inputPaths[1]!,Buffer.concat([inputBytes[1]!,Buffer.from([0])]));await rejection([requestReview],/实际素材已改变/,["en"]);await writeFile(inputPaths[1]!,inputBytes[1]!);
  console.info("wrong-language, wrong-voice, stale, duplicate, dimensions, non-square SAR, display matrix, same decoded picture and changed source all rejected without publication");
  const result=await send({kind:"portableDelivery",...scope(),languages:["zh-CN","en"],manualPictureReviews:[requestReview],outputPath:join(root,"actual")});
  if(result.kind!=="portableDelivery")throw Error("Expected localized delivery");
  expect(result.manifest.pictures).toHaveLength(2);
  expect(result.manifest.variants[0]!.manualPictureReviews).toBeUndefined();
  const evidence=result.manifest.variants[1]!.manualPictureReviews?.[0];if(!evidence)throw Error("Missing manual picture evidence");
  expect(evidence).toMatchObject(requestReview);expect(evidence.originalDecodedSha256).not.toEqual(evidence.candidateDecodedSha256);
  expect(result.manifest.variants[0]!.decodedPictureSha256).not.toBe(result.manifest.variants[1]!.decodedPictureSha256);
  const originals=result.manifest.pictures.find(p=>p.id===result.manifest.variants[0]!.pictureId)!.basis!.cuts;
  const localized=result.manifest.pictures.find(p=>p.id===result.manifest.variants[1]!.pictureId)!.basis!.cuts;
  expect(localized[0]).toEqual(originals[0]);expect(localized[2]).toEqual(originals[2]);expect(originals[1]!.assetId).toBe(sourceAssets[1]!.id);expect(localized[1]!.assetId).toBe(sourceAssets[3]!.id);
  for(let i=0;i<2;i++){
   const b=result.manifest.variants[i]!,baseline=expected.get(b.language)!;
   const bPcm=pcm(join(result.directory,b.pcmMix.path));
   expect(baseline.pcm.length).toBe(144000*8);expect(bPcm.equals(baseline.pcm)).toBe(true);expect(b.audioMode).toBe("mixed");expect(b.nativeAudio).toEqual([]);
   expect(await readFile(join(result.directory,b.srt.path),"utf8")).toBe(baseline.srt);
  }
  expect(pcm(join(result.directory,result.manifest.variants[0]!.pcmMix.path)).equals(pcm(join(result.directory,result.manifest.variants[1]!.pcmMix.path)))).toBe(false);
  const rgb=(path:string,frame:number)=>ff(["-i",path,"-vf",`select=eq(n\\,${frame})`,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"]);
  const a=join(result.directory,result.manifest.variants[0]!.mp4.path),b=join(result.directory,result.manifest.variants[1]!.mp4.path);
  for(const f of [0,29,60,89])expect(rgb(b,f).equals(rgb(a,f))).toBe(true);
  expect(rgb(a,30)[1]).toBeGreaterThan(200);expect(rgb(b,30)[0]).toBeGreaterThan(200);expect(rgb(b,30)[1]).toBeLessThan(20);
  const {manifestDigest,...wrong}=structuredClone(result.manifest);expect(digest(wrong)).toBe(manifestDigest);
  wrong.variants[1]!.manualPictureReviews![0]!.language="zh-CN";
  expect(()=>validateManifest({...wrong,manifestDigest:digest(wrong)})).toThrow(/语种回片/);
  expect(await verifyDeliveryBundle(result.directory,tools)).toEqual(result.manifest);
  expect(project(await send({kind:"snapshot"}))).toEqual(original);
  await send({kind:"close"});s=project(await send({kind:"open",directory}));expect(s).toEqual(original);
  const stale=requestReview;
  s=project(await send({kind:"edit",...scope(),operationId:randomUUID(),edit:{type:"renameProject",title:"changed"}}));
  await rejection([stale],/依据已变化/);
  for(let i=0;i<inputPaths.length;i++){expect(await readFile(inputPaths[i]!)).toEqual(inputBytes[i]);expect(await readFile(allPaths[i]!)).toEqual(inputBytes[i]);}
 }finally{await send({kind:"close"}).catch(()=>{});await rm(root,{recursive:true,force:true});}
},360000);
