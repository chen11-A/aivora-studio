import {it,expect} from "vitest";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {createProject,type ProjectCommand} from "../core";
import {importMedia,renderPcm} from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {compileVoiceTracks,assertAppliedSubtitleVoices,type SubtitleDocument} from "../subtitles";
import {validateMcpTimeline} from "../mcp/scope";
import {copyContinuityPreview} from "./continuity-preview";
import {reviewContinuity} from "./continuity-reference";
import {continuityBasis} from "./continuity-basis";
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
it("exports actual base-frame 58, not source tail 59 / uncut source / alternate, and verifies the same adopted adjacency and bytes",async()=>{
 const root=await mkdtemp(join(tmpdir(),"aivora-tail-reference-")),send=await transport();
 const directory=join(root,"project"),source=join(root,"60fps.mp4"),alternate=join(root,"alternate.mp4"),voice=join(root,"voice.wav");
 try{
  ff(["-f","lavfi","-i","color=red:s=64x64:r=60:d=2","-vf","drawbox=x=0:y=0:w=64:h=64:color=lime:t=fill:enable='eq(n,58)'","-an","-c:v","libx264","-pix_fmt","yuv420p",source]);
  ff(["-f","lavfi","-i","color=blue:s=64x64:r=30:d=2","-an","-c:v","libx264","-pix_fmt","yuv420p",alternate]);
  ff(["-f","lavfi","-i","sine=frequency=800:sample_rate=48000:duration=0.5","-c:a","pcm_f32le",voice]);
  const blank:TimelineDocument={version:1,width:64,height:64,frameRate:{num:30,den:1},audioMode:"mixed",tracks:[]};
  const script="走吧。\n进门。\n回头。",repo=createProject(directory,{title:"actual tail",scriptText:script,timeline:blank,episodes:[{id:"e",title:"集"}]},validateMcpTimeline);
  let originals!:Map<string,string>,doc!:SubtitleDocument;
  try{
   const run=(command:ProjectCommand<TimelineDocument>)=>repo.execute({expectedRevision:repo.snapshot().revision,operationId:randomUUID(),command});
   const [src,alt,recording]=await Promise.all([source,alternate,voice].map(path=>importMedia(path,directory,tools)));
   originals=new Map([[src!.id,source],[alt!.id,alternate],[recording!.id,voice]]);run({type:"addAssets",assets:[src!,alt!,recording!]});
   const scriptRevision=repo.snapshot().film.scriptRevision,outlineId="o",proposalId="p",sceneId="s";
   run({type:"setFilmOutline",outline:{id:outlineId,scriptRevision,scenes:[{id:sceneId,episodeId:"e",title:"屋内"}],entities:[{id:"actor",kind:"character",name:"甲"}],
    beats:[{id:"a",sceneId,kind:"dialogue",text:"走吧。",sourceStart:0,sourceEnd:3,speakerId:"actor"},{id:"b",sceneId,kind:"action",text:"进门。",sourceStart:4,sourceEnd:7},{id:"c",sceneId,kind:"dialogue",text:"回头。",sourceStart:8,sourceEnd:11,speakerId:"actor"}]}});
   const shots=["a","b","c"].map(id=>({id:"shot-"+id,sceneId,title:id,beatIds:[id],lines:id==="a"||id==="c"?[{beatId:id,speakerId:"actor",text:id==="a"?"走吧。":"回头。"}]:[],durationTick:T,referenceEntityIds:["actor"]}));
   run({type:"addDirectorProposal",proposal:{id:proposalId,scriptRevision,outlineId,shots}});run({type:"adoptDirectorProposal",proposalId});
   const basis={scriptRevision,outlineId,proposalId,referenceCandidateIds:[],sourceInTick:0,sourceOutTick:2*T};
   const takes=[{...basis,id:"take-a",shotId:"shot-a",assetId:src!.id},{...basis,id:"take-b",shotId:"shot-b",assetId:alt!.id},{...basis,id:"take-c",shotId:"shot-c",assetId:alt!.id},{...basis,id:"unused",shotId:"shot-a",assetId:alt!.id,sourceOutTick:T}];
   for(const take of takes)run({type:"addShotTake",take});
   const clips=takes.slice(0,3).map((take,i)=>({id:"clip-"+i,shotId:take.shotId,takeId:take.id,assetId:take.assetId,sourceInTick:0,sourceOutTick:T,timelineStartTick:i*T,audio:{participation:"mute" as const}}));
   for(let i=0;i<3;i++)run({type:"adoptShotTake",takeId:takes[i]!.id,timeline:{...blank,tracks:[{id:"v",kind:"video",clips:clips.slice(0,i+1)}]}});
   run({type:"setShotLock",shotId:"shot-a",locked:true});run({type:"setShotLock",shotId:"shot-c",locked:true});
   doc={version:1,language:"zh-CN",lines:[{id:"line",beatId:"c",shotId:"shot-c",takeId:"take-c",originClipId:"clip-2",videoAssetId:alt!.id,sourceInTick:60000,sourceOutTick:180000,sourceText:"回头。",variants:[{language:"zh-CN",text:"回头。",revision:0,manual:true,voice:{assetId:recording!.id,sourceInTick:0,sourceOutTick:120000}},{language:"en",text:"Look back.",revision:0,manual:true}]}]};
   const picture=repo.snapshot().timeline;run({type:"setEpisodeSubtitles",episodeId:"e",document:doc});
   run({type:"replaceTimeline",timeline:{...picture,tracks:[...picture.tracks,...compileVoiceTracks(doc,compileTimeline(picture),repo.snapshot().assets)]}});
  }finally{repo.close();}
  const project=(r:WorkerResponse)=>{if(r.kind!=="project")throw Error("Expected project");return r.snapshot;};
  let s=project(await send({kind:"open",directory}));const original=s;
  const scope=()=>({projectId:s.project.id,revision:s.revision}),media=(id:string)=>join(directory,s.assets.find(a=>a.id===id)!.relativePath);
  const edit=async(edit:RevisionEdit)=>{s=project(await send({kind:"edit",...scope(),edit,operationId:randomUUID()}));};
  const actualPcm=async(name:string)=>{const p=join(root,name+".wav");await renderPcm(compileTimeline(s.timeline),media,p,tools);return ff(["-i",p,"-c:a","pcm_f32le","-f","f32le","-"]);};
  const before=await actualPcm("before");expect(before.some(x=>x!==0)).toBe(true);
  const outputPath=join(root,"reference");
  const request={kind:"continuityReference" as const,...scope(),shotId:"shot-b",outputPath};
  const response=await send(request);if(response.kind!=="continuityReference")throw Error("No tail");
  const r=response.receipt;expect(r.basis).toMatchObject({targetShotId:"shot-b",previous:{clipId:"clip-0",takeId:"take-a",shotId:"shot-a",sourceInTick:0,sourceOutTick:T},displayFrame:29,sourceTick:232000});
  expect(r.source.index).toBe(58);
  // Independent real FFprobe verifies the timestamp of the selected decoded index.
  const probe=spawnSync(tools.ffprobePath,["-v","error","-select_streams","v:0","-show_frames","-show_entries","frame=best_effort_timestamp","-of","json",source],{encoding:"utf8"});expect(probe.status).toBe(0);
  const frames=JSON.parse(probe.stdout).frames;expect(frames).toHaveLength(120);expect(r.source.pts).toBe(String(frames[58].best_effort_timestamp));expect(r.source.firstPts).toBe(String(frames[0].best_effort_timestamp));
  const pixel=(args:string[])=>{const pixels=ff([...args,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"]);return [...pixels.subarray((32*64+32)*3,(32*64+32)*3+3)];};
  const green=pixel(["-i",response.path]),red=pixel(["-i",source,"-vf","select=eq(n\\,59)"]);
  expect(green[1]).toBeGreaterThan(200);expect(green[0]).toBeLessThan(20);expect(red[0]).toBeGreaterThan(200);expect(red[1]).toBeLessThan(20);
  expect(r.basis.previous.sha256).toBe(s.assets.find(a=>a.id===r.basis.previous.assetId)?.sha256);
  const check=async(expected:string)=>{const response2=await send({kind:"continuityCheck",...scope(),referenceId:response.referenceId});expect(response2).toMatchObject({kind:"continuityCheck",status:expected});};
  await check("current");
  // Cancellation during actual ref validation must propagate, not resemble file corruption.
  const controller=new AbortController();const entry={directory:outputPath,receipt:r};
  await expect(reviewContinuity(entry,()=>{controller.abort();return s;},media,controller.signal)).rejects.toThrow(/已取消/);
  await expect(reviewContinuity(entry,()=>s,media,controller.signal)).rejects.toThrow(/已取消/);
  await check("current");expect(project(await send({kind:"snapshot"}))).toEqual(original);expect((await actualPcm("after")).equals(before)).toBe(true);
  assertAppliedSubtitleVoices(s.timeline,doc,s.assets);
  await expect(send(request)).rejects.toThrow();await check("current"); // cannot overwrite export
  await expect(send({...request,shotId:"shot-a",outputPath:join(root,"no-previous")})).rejects.toThrow(/前镜/);
  await edit({type:"renameProject",title:"unrelated"});await check("current");
  await edit({type:"setShotLock",shotId:"shot-a",locked:false});await check("current");
  // Rolling the preceding boundary alters the actual displayed last frame.
  await edit({type:"roll",leftClipId:"clip-0",rightClipId:"clip-1",deltaFrames:1});
  await check("historical");await edit({type:"undo"});await check("current");
  // Different take, even same shot, must no longer claim this stored artifact is current.
  await edit({type:"adoptShotTake",takeId:"unused"});await check("historical");
  await edit({type:"undo"});await check("current");
  await edit({type:"reorder",clipIds:["clip-1","clip-0","clip-2"]});await check("historical");
  await edit({type:"undo"});await check("current");
  const notPlaced={...s,production:{...s.production,takeSelections:s.production.takeSelections.filter(t=>t.shotId==="shot-a")},timeline:{...s.timeline,tracks:[{id:"v",kind:"video" as const,clips:s.timeline.tracks.find(t=>t.kind==="video")!.clips.slice(0,1)}]}};
  expect(continuityBasis(notPlaced,"shot-b")).toMatchObject({targetPlacement:null,previous:{takeId:"take-a"},displayFrame:29});
  expect(()=>continuityBasis(notPlaced,"shot-c")).toThrow(/前镜/);
  const crossScene={...s,film:{...s.film,proposals:s.film.proposals.map(p=>({...p,shots:p.shots.map(shot=>shot.id==="shot-a"?{...shot,sceneId:"different"}:shot)}))}};
  expect(()=>continuityBasis(crossScene,"shot-b")).toThrow(/跨场次/);
  const png=await readFile(response.path),cache=join(root,"cache.png");
  // Controlled post-Worker-check change: main must reject the actual copied
  // bytes, delete only its own cache, and leave the exported bytes untouched.
  const altered=Buffer.concat([png,Buffer.from([0])]);await writeFile(response.path,altered);
  await expect(copyContinuityPreview(response.path,cache,r.png)).rejects.toThrow(/复制件校验失败/);
  await expect(readFile(cache)).rejects.toMatchObject({code:"ENOENT"});expect((await readFile(response.path)).equals(altered)).toBe(true);
  await check("damaged");await writeFile(response.path,png);
  await writeFile(cache,altered);const refreshed=join(root,"new-cache.png");
  await copyContinuityPreview(response.path,refreshed,r.png);expect((await readFile(refreshed)).equals(png)).toBe(true);expect((await readFile(cache)).equals(altered)).toBe(true);
  await expect(copyContinuityPreview(response.path,cache,r.png)).rejects.toMatchObject({code:"EEXIST"});expect((await readFile(cache)).equals(altered)).toBe(true);
  await check("current");
  const manifest=join(outputPath,"manifest.json"),bytes=await readFile(manifest);await writeFile(manifest,JSON.stringify({...r,source:{...r.source,index:59}}));await check("damaged");await writeFile(manifest,bytes);await check("current");
  const sourcePath=media(r.basis.previous.assetId),sourceBytes=await readFile(sourcePath);await writeFile(sourcePath,Buffer.concat([sourceBytes,Buffer.from([0])]));await check("damaged");await writeFile(sourcePath,sourceBytes);await check("current");
  for(const [id,path] of originals)expect((await readFile(media(id))).equals(await readFile(path))).toBe(true);
 }finally{await send({kind:"close"}).catch(()=>{});await rm(root,{recursive:true,force:true});}
},90000);
