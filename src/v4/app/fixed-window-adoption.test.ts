import {it,expect} from "vitest";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {createProject,type ProjectCommand} from "../core";
import {importMedia,renderPcm,previewFrame} from "../media";
import {compileTimeline,mapVideoFrame,type TimelineDocument} from "../timeline";
import {compileVoiceTracks,compileSubtitles,assertAppliedSubtitleVoices,type SubtitleDocument} from "../subtitles";
import {validateMcpTimeline} from "../mcp/scope";
import type {WorkerEvent,WorkerEnvelope,WorkerRequest,WorkerResponse,RevisionEdit} from "./contracts";
const T=240000,tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
function ff(args:string[]){const r=spawnSync(tools.ffmpegPath,["-v","error","-nostdin","-threads","1","-filter_threads","1",...args],{windowsHide:true,maxBuffer:8*1024*1024});if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;}
async function transport(){
 let listener!:(event:{data:WorkerEnvelope})=>void,answer!:(r:WorkerEvent)=>void;
 const saved=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof listener)=>{listener=fn;},postMessage:(r:WorkerEvent)=>{if(!("ready" in r))answer(r);}}});
 try{await import("./worker");}finally{if(saved)Object.defineProperty(process,"parentPort",saved);else Reflect.deleteProperty(process,"parentPort");}
 return (request:WorkerRequest)=>new Promise<WorkerResponse>((resolve,reject)=>{const id=randomUUID();answer=r=>{if("ready" in r||r.id!==id)reject(Error("Unexpected reply"));else if(r.ok)resolve(r.response);else reject(Error(r.error));};listener({data:{id,request}});});
}
it("ordinary local take replacement cannot keep an applied old source anchor; explicit fixed window preserves real neighboring frames and PCM",async()=>{
 const root=await mkdtemp(join(tmpdir(),"aivora-fixed-window-")),send=await transport(),directory=join(root,"project");
 try{
  const paths=["old","new","left","right"].map(n=>join(root,n+".mp4")),voicePath=join(root,"voice.wav"),ambPath=join(root,"amb.wav");
  for(const [index,color] of ["lime","red","blue","yellow"].entries())ff(["-f","lavfi","-i",`color=${color}:s=64x64:r=30:d=${index===0?2:1}`,"-f","lavfi","-i",`sine=frequency=${200+index*250}:sample_rate=48000:duration=${index===0?2:1}`,"-c:v","libx264","-pix_fmt","yuv420p","-c:a","aac","-shortest",paths[index]!]);
  ff(["-f","lavfi","-i","sine=frequency=800:sample_rate=48000:duration=0.5","-c:a","pcm_f32le",voicePath]);ff(["-f","lavfi","-i","sine=frequency=330:sample_rate=48000:duration=3","-c:a","pcm_f32le",ambPath]);
  const blank:TimelineDocument={version:1,width:64,height:64,frameRate:{num:30,den:1},audioMode:"mixed",tracks:[]};
  const repo=createProject(directory,{title:"fixed window test",scriptText:"开门。\n走吧。\n回头。",timeline:blank,episodes:[{id:"e",title:"集"}]},validateMcpTimeline);
  let originals!:Map<string,string>,freshId!:string,oldId!:string,doc!:SubtitleDocument;
  try{
   const run=(command:ProjectCommand<TimelineDocument>)=>repo.execute({expectedRevision:repo.snapshot().revision,operationId:randomUUID(),command});
   const [old,fresh,left,right,voice,amb]=await Promise.all([...paths,voicePath,ambPath].map(path=>importMedia(path,directory,tools)));
   oldId=old!.id;freshId=fresh!.id;originals=new Map([[oldId,paths[0]!],[freshId,paths[1]!],[left!.id,paths[2]!],[right!.id,paths[3]!],[voice!.id,voicePath],[amb!.id,ambPath]]);
   run({type:"addAssets",assets:[old!,fresh!,left!,right!,voice!,amb!]});
   const scriptRevision=repo.snapshot().film.scriptRevision,outlineId="o",proposalId="p",sceneId="s";
   run({type:"setFilmOutline",outline:{id:outlineId,scriptRevision,scenes:[{id:sceneId,episodeId:"e",title:"屋内"}],entities:[{id:"actor",kind:"character",name:"甲"}],
     beats:[{id:"a",sceneId,kind:"action",text:"开门。",sourceStart:0,sourceEnd:3},{id:"b",sceneId,kind:"dialogue",text:"走吧。",speakerId:"actor",sourceStart:4,sourceEnd:7},{id:"c",sceneId,kind:"action",text:"回头。",sourceStart:8,sourceEnd:11}]}});
   const shots=["a","b","c"].map(id=>({id:"shot-"+id,sceneId,title:id,beatIds:[id],lines:id==="b"?[{beatId:id,speakerId:"actor",text:"走吧。"}]:[],durationTick:T,referenceEntityIds:["actor"]}));
   run({type:"addDirectorProposal",proposal:{id:proposalId,scriptRevision,outlineId,shots}});run({type:"adoptDirectorProposal",proposalId});
   const basis={scriptRevision,outlineId,proposalId,referenceCandidateIds:[],sourceInTick:0,sourceOutTick:T};
   const takes=[{...basis,id:"take-a",shotId:"shot-a",assetId:left!.id},{...basis,id:"take-b",shotId:"shot-b",assetId:oldId,sourceInTick:T,sourceOutTick:2*T},{...basis,id:"take-c",shotId:"shot-c",assetId:right!.id},
    {...basis,id:"new",shotId:"shot-b",assetId:freshId},{...basis,id:"long",shotId:"shot-b",assetId:oldId,sourceOutTick:2*T}];
   for(const take of takes)run({type:"addShotTake",take});
   const clips=takes.slice(0,3).map((take,i)=>({id:"clip-"+i,shotId:take.shotId,takeId:take.id,assetId:take.assetId,sourceInTick:i===1?T:0,sourceOutTick:i===1?2*T:T,timelineStartTick:i*T,audio:{participation:"mute" as const}}));
   for(let i=0;i<3;i++)run({type:"adoptShotTake",takeId:takes[i]!.id,timeline:{...blank,tracks:[{id:"v",kind:"video",clips:clips.slice(0,i+1)}]}});
   run({type:"setShotLock",shotId:"shot-a",locked:true});run({type:"setShotLock",shotId:"shot-c",locked:true});
   doc={version:1,language:"zh-CN",lines:[{id:"line",beatId:"b",shotId:"shot-b",takeId:"take-b",originClipId:"clip-1",videoAssetId:oldId,sourceInTick:T+48000,sourceOutTick:T+168000,sourceText:"走吧。",variants:[{language:"zh-CN",text:"走吧。",revision:0,manual:true,voice:{assetId:voice!.id,sourceInTick:0,sourceOutTick:120000}},{language:"en",text:"Let's go.",revision:0,manual:true}]}]};
   run({type:"setEpisodeSubtitles",episodeId:"e",document:doc});
   const picture=repo.snapshot().timeline;run({type:"replaceTimeline",timeline:{...picture,tracks:[...picture.tracks,...compileVoiceTracks(doc,compileTimeline(picture),repo.snapshot().assets),{id:"amb",kind:"audio",clips:[{id:"amb-clip",assetId:amb!.id,sourceInTick:0,sourceOutTick:3*T,timelineStartTick:0,audioRole:"ambience",gain:.375,pan:-.25}]}]}});
  }finally{repo.close();}
  const project=(r:WorkerResponse)=>{if(r.kind!=="project")throw Error("Expected project");return r.snapshot;};
  let s=project(await send({kind:"open",directory}));const original=s;
  const scope=()=>({projectId:s.project.id,revision:s.revision}),media=(id:string)=>join(directory,s.assets.find(a=>a.id===id)!.relativePath);
  const edit=async(edit:RevisionEdit)=>{s=project(await send({kind:"edit",...scope(),edit,operationId:randomUUID()}));};
  const rejected=async(e:RevisionEdit,error:RegExp)=>{await expect(edit(e)).rejects.toThrow(error);expect(project(await send({kind:"snapshot"}))).toEqual(s);};
  const replace={type:"adoptShotTake" as const,takeId:"new",fixedWindow:true as const,subtitleReanchorReviewed:true as const};
  const docNow=()=>s.production.subtitleDocuments[0]!.document;
  const actualPcm=async(name:string)=>{const p=join(root,name+".wav");await renderPcm(compileTimeline(s.timeline),media,p,tools);return ff(["-i",p,"-c:a","pcm_f32le","-f","f32le","-"]);};
  const pixels=async(name:string)=>{const plan=compileTimeline(s.timeline),result:Uint8Array[]=[];for(const frame of [29,30,59,60]){
   const dest=join(root,name+frame+".png");await previewFrame(plan,frame,media,dest,tools);const rgb=ff(["-i",dest,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"]);result.push(rgb.subarray(0,3));}return result;};
  const originalFrames=await pixels("old"),pcm=await actualPcm("old");expect(pcm.some(x=>x!==0)).toBe(true);
  // Under existing ordinary adopt, old applied voice can no longer map to the replacement.
  await rejected({type:"adoptShotTake",takeId:"new"},/字幕|配音/);
  await rejected({type:"adoptShotTake",takeId:"new",fixedWindow:true},/明确确认/);
  await rejected({...replace,takeId:"long"},/不等长/);
  await edit({type:"setShotLock",shotId:"shot-b",locked:true});await rejected(replace,/已锁定/);await edit({type:"undo"});
  await edit({type:"setVideoAudio",clipId:"clip-1",audio:{participation:"clean-ambient",gain:.5}});await rejected(replace,/原声/);await edit({type:"undo"});
  const oldBytes=await readFile(media(oldId));await writeFile(media(oldId),Buffer.concat([oldBytes,Buffer.from([0])]));await rejected(replace,/素材摘要|素材大小|素材/);await writeFile(media(oldId),oldBytes);
  const candidate=await readFile(media(freshId));await writeFile(media(freshId),Buffer.concat([candidate,Buffer.from([0])]));await rejected(replace,/素材摘要|素材大小|素材/);await writeFile(media(freshId),candidate);
  // Integration witness: the same packaged Worker handles fixed-window
  // edits and local director review; a prior revision cannot dispatch after adoption.
  const previousScope=scope(),directorBefore=await send({kind:"previewDirectorRequest",...previousScope});
  if(directorBefore.kind!=="directorRequestPreview")throw Error("Expected director preview");
  expect(directorBefore.prepared).toBeUndefined();expect(project(await send({kind:"snapshot"}))).toEqual(s);
  const previousRevision=s.revision;await edit(replace);const applied=s;
  await expect(send({kind:"dispatchDirectorCandidate",...previousScope,requestId:directorBefore.request.requestId,preparationId:"forged"})).rejects.toThrow(/变化/);
  const directorAfter=await send({kind:"previewDirectorRequest",...scope()});
  if(directorAfter.kind!=="directorRequestPreview")throw Error("Expected director preview");
  expect(directorAfter.request.requestId).not.toBe(directorBefore.request.requestId);expect(directorAfter.prepared).toBeUndefined();
  await expect(send({kind:"dispatchDirectorCandidate",...scope(),requestId:directorAfter.request.requestId,preparationId:"forged"})).rejects.toThrow(/赠金-only/);
  await expect(send({kind:"finalizeDirectorDraft",...scope(),draftId:"forged"})).rejects.toThrow(/没有可核实/);
  expect(project(await send({kind:"snapshot"}))).toEqual(applied);
  expect(s.revision).toBe(previousRevision+1);
  const oldClips=original.timeline.tracks.find(t=>t.kind==="video")!.clips,newClips=s.timeline.tracks.find(t=>t.kind==="video")!.clips;
  expect(newClips).toEqual([oldClips[0],{...oldClips[1],assetId:freshId,takeId:"new",sourceInTick:0,sourceOutTick:T},oldClips[2]]);
  expect(s.production.takeSelections).toEqual([{shotId:"shot-a",takeId:"take-a",locked:true},{shotId:"shot-b",takeId:"new",locked:false},{shotId:"shot-c",takeId:"take-c",locked:true}]);
  expect(s.production.takes).toEqual(original.production.takes);expect(s.assets).toEqual(original.assets);expect(s.stage).toEqual(original.stage);
  expect(docNow().lines[0]).toMatchObject({takeId:"new",videoAssetId:freshId,sourceInTick:48000,sourceOutTick:168000,variants:doc.lines[0]!.variants});expect(docNow().lines[0]!.id).not.toBe("line");
  assertAppliedSubtitleVoices(s.timeline,docNow(),s.assets);expect(s.timeline.tracks.find(t=>t.id==="amb")).toEqual(original.timeline.tracks.find(t=>t.id==="amb"));
  for(const language of ["zh-CN","en"]){const old=compileSubtitles({...doc,language},compileTimeline(original.timeline)).cues[0]!,current=compileSubtitles({...docNow(),language},compileTimeline(s.timeline)).cues[0]!;expect([current.startTick,current.endTick,current.text]).toEqual([old.startTick,old.endTick,old.text]);}
  const plan=compileTimeline(s.timeline);expect(plan.totalFrames).toBe(90);expect([29,30,59,60].map(f=>mapVideoFrame(plan,f)?.span.assetId)).toEqual([oldClips[0]!.assetId,freshId,freshId,oldClips[2]!.assetId]);
  const newFrames=await pixels("new");expect(newFrames[0]).toEqual(originalFrames[0]);expect(newFrames[3]).toEqual(originalFrames[3]);
  expect(newFrames[1]![0]).toBeGreaterThan(200);expect(newFrames[1]![1]).toBeLessThan(20);expect(originalFrames[1]![1]).toBeGreaterThan(200);
  expect((await actualPcm("new")).equals(pcm)).toBe(true);
  await expect(send({kind:"edit",projectId:s.project.id,revision:previousRevision,operationId:randomUUID(),edit:replace})).rejects.toThrow(/变化/);
  await edit({type:"undo"});expect(s.timeline).toEqual(original.timeline);expect(s.production).toEqual(original.production);
  await writeFile(media(freshId),Buffer.concat([candidate,Buffer.from([0])]));await rejected({type:"redo"},/素材摘要|素材大小|素材/);await writeFile(media(freshId),candidate);
  await edit({type:"redo"});expect(s.timeline).toEqual(applied.timeline);expect(s.production).toEqual(applied.production);
  const closed=s;await send({kind:"close"});s=project(await send({kind:"open",directory}));expect(s).toEqual(closed);
  expect((await actualPcm("reopened")).equals(pcm)).toBe(true);
  for(const [id,path] of originals)expect((await readFile(media(id))).equals(await readFile(path))).toBe(true);

  // Independently reproduced normal edit path: after removing applied voice,
  // ordinary local replacement leaves the old source-bound subtitle historical.
  // The old take must not silently revive that caption when returning in place.
  await edit({type:"undo"});await edit({type:"clearAppliedSubtitleVoiceTracks"});
  await edit({type:"adoptShotTake",takeId:"new"});
  const cueTimes=(language:string)=>compileSubtitles({...docNow(),language},compileTimeline(s.timeline)).cues.map(c=>[c.lineId,c.startTick,c.endTick,c.text]);
  expect(cueTimes("zh-CN")).toEqual([]);expect(cueTimes("en")).toEqual([]);
  const oldTake={type:"adoptShotTake" as const,takeId:"take-b",fixedWindow:true as const,subtitleReanchorReviewed:true as const};
  await rejected(oldTake,/历史字幕/); // no currently anchored line to reanchor
  expect(docNow().lines).toEqual(doc.lines);
  const second={...docNow().lines[0]!,id:"line-b",takeId:"new",videoAssetId:freshId,sourceInTick:176000,sourceOutTick:224000,
    variants:[{language:"zh-CN",text:"走吧。",revision:0,manual:true},{language:"en",text:"Go now.",revision:0,manual:true}]};
  await edit({type:"setEpisodeSubtitles",episodeId:"e",document:{...docNow(),lines:[...docNow().lines,second]}});
  expect(cueTimes("zh-CN")).toEqual([["line-b",416000,464000,"走吧。"]]);
  expect(cueTimes("en")).toEqual([["line-b",416000,464000,"Go now."]]);
  await rejected(oldTake,/历史字幕/); // even explicit confirmation of B cannot revive A
  expect(cueTimes("zh-CN")).toEqual([["line-b",416000,464000,"走吧。"]]);
  expect(cueTimes("en")).toEqual([["line-b",416000,464000,"Go now."]]);
  expect(docNow().lines.map(line=>line.id)).toEqual(["line","line-b"]);
 }finally{await send({kind:"close"}).catch(()=>{});await rm(root,{recursive:true,force:true});}
},90000);
