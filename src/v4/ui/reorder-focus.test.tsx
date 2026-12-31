// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {it,expect,vi} from "vitest";
import {randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {App} from "./App";
import {createProject,type ProjectCommand} from "../core";
import {importMedia,renderPcm,type MediaTools} from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {compileSubtitles,assertAppliedSubtitleVoices,type SubtitleDocument} from "../subtitles";
import {sampleStageFrame,type SceneStage} from "../stage";
import {stageGuideBasis} from "../stage-export";
import type {WorkerEnvelope,WorkerEvent,WorkerRequest,WorkerResponse,DesktopResponse,DesktopRequest,Snapshot} from "../app/contracts";

const tools:MediaTools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
const tick=8000,sec=240000,frameRate={num:30,den:1};
const empty:TimelineDocument={version:1,width:640,height:360,frameRate,audioMode:"tracks",tracks:[]};
function ff(args:string[],input?:Buffer){
 const r=spawnSync(tools.ffmpegPath,["-v","error","-nostdin","-threads","1","-filter_threads","1",...args],{input,maxBuffer:32*1024*1024,windowsHide:true});
 if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;
}
function marker(path:string,base:number){
 const w=160,h=90,raw=Buffer.alloc(w*h*30);
 for(let n=0;n<30;n++)for(let y=0;y<h;y++)for(let x=0;x<w;x++)
  raw[(n*h+y)*w+x]=y<28?(((base+n)>>Math.floor(x*8/w))&1?235:16):45+base;
 ff(["-f","rawvideo","-pixel_format","gray","-video_size","160x90","-framerate","30","-i","pipe:0","-an","-c:v","libx264","-threads","1","-pix_fmt","yuv420p","-preset","ultrafast","-crf","12",path],raw);
}
function sound(path:string,count:number,level:number){
 const raw=Buffer.alloc(count*4);for(let i=0;i<raw.length;i+=2)raw.writeInt16LE(level,i);
 ff(["-f","s16le","-ar","48000","-ac","2","-i","pipe:0","-c:a","pcm_s16le",path],raw);
}
function ids(path:string){
 const data=ff(["-i",path,"-map","0:v:0","-vf","scale=80:40:flags=area,format=gray","-pix_fmt","gray","-f","rawvideo","-"]);
 expect(data.length%3200).toBe(0);const result:number[]=[];
 for(let n=0;n<data.length/3200;n++){let id=0;for(let k=0;k<8;k++)if(data[n*3200+5*80+10*k+5]!>128)id|=1<<k;result.push(id);}
 return result;
}
function captionPixels(path:string,frame:number){
 const data=ff(["-i",path,"-vf",`select=eq(n\\,${frame})`,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"]);
 expect(data.length).toBe(640*360*3);let count=0;
 for(let i=640*180*3;i<data.length;i+=3)if(data[i]!>160&&data[i+1]!>160&&data[i+2]!>160)count++;
 return count;
}
const pcm=(path:string)=>ff(["-i",path,"-map","0:a:0","-c:a","pcm_f32le","-f","f32le","-"]);
function stageWorld(id:string,x:number,durationTick:number):SceneStage{
 return {sceneId:id,durationTick,objects:[{id:"actor-"+id,entityId:"actor",shape:"capsule",size:[.6,1.8,.6],
  keyframes:[{tick:0,position:[x,.9,0],rotation:[0,0,0]},{tick:durationTick,position:[x+2,.9,0],rotation:[0,0,0]}]}],
  cameras:[{id:"camera-"+id,name:id,fov:50,keyframes:[{tick:0,position:[x,3,8],target:[x,1,0]}]}],landmarks:[]};
}
async function seed(root:string){
 const project=join(root,"project"),lines=["甲走进门。","甲看向窗。","甲：再见。"],script=lines.join("\n");
 const repo=createProject(project,{title:"跨场三镜调序",scriptText:script,timeline:empty,episodes:[{id:"e",title:"第一集"}]});
 const write=(command:ProjectCommand<TimelineDocument>)=>repo.execute({expectedRevision:repo.snapshot().revision,operationId:randomUUID(),command});
 const sources=new Map<string,Buffer>();
 async function add(path:string){const {id,kind,name,relativePath,sha256,byteLength,durationTick}=await importMedia(path,project,tools);
  const asset={id,kind,name,relativePath,sha256,byteLength,durationTick};write({type:"addAsset",asset});sources.set(id,readFileSync(path));return asset;}
 try{
  const videos:Awaited<ReturnType<typeof add>>[]=[];for(const [i,base] of [1,31,61,91].entries()){const path=join(root,`marker-${i}.mp4`);marker(path,base);videos.push(await add(path));}
  const voicePath=join(root,"voice.wav"),ambPath=join(root,"ambience.wav"),referencePath=join(root,"reference.png");
  // Non-musical constant PCM markers, not natural speech.
  sound(voicePath,12000,8192);sound(ambPath,24000,2048);
  ff(["-f","lavfi","-i","color=c=gray:s=32x32","-frames:v","1","-c:v","png","-threads","1",referencePath]);
  const voice=await add(voicePath),ambience=await add(ambPath),reference=await add(referencePath);
  const revision=repo.snapshot().film.scriptRevision,sceneIds=["s1","s1","s2"],starts=[0,lines[0]!.length+1,lines[0]!.length+lines[1]!.length+2];
  const scenes=[{id:"s1",episodeId:"e",title:"门边",locationId:"door"},{id:"s2",episodeId:"e",title:"窗外",locationId:"window"}];
  const beats=lines.map((text,i)=>({id:`beat-${i}`,sceneId:sceneIds[i]!,kind:i===2?"dialogue" as const:"action" as const,
   text:i===2?"再见。":text,sourceStart:starts[i]!,sourceEnd:starts[i]!+text.length,characterIds:["actor"],...(i===2?{speakerId:"actor"}:{})}));
  write({type:"setFilmOutline",outline:{id:"outline",scriptRevision:revision,scenes,beats,entities:[
   {id:"actor",kind:"character",name:"甲"},{id:"door",kind:"location",name:"门边"},{id:"window",kind:"location",name:"窗外"}]}});
  write({type:"addAssetCandidate",candidate:{id:"actor-ref",entityId:"actor",role:"primary",assetId:reference.id,outlineId:"outline",scriptRevision:revision}});
  write({type:"adoptAssetCandidate",candidateId:"actor-ref"});
  const shotIds=["A","B","C"],shots=shotIds.map((id,i)=>({id,sceneId:sceneIds[i]!,title:id,beatIds:[beats[i]!.id],durationTick:sec,
   referenceEntityIds:["actor",i===2?"window":"door"],lines:i===2?[{beatId:beats[i]!.id,speakerId:"actor",text:"再见。"}]:[]}));
  write({type:"addDirectorProposal",proposal:{id:"proposal",outlineId:"outline",scriptRevision:revision,shots}});write({type:"adoptDirectorProposal",proposalId:"proposal"});
  const basis={scriptRevision:revision,outlineId:"outline",proposalId:"proposal",referenceCandidateIds:["actor-ref"]};
  const takes=shotIds.map((shotId,i)=>({...basis,id:"take-"+shotId,shotId,assetId:videos[i]!.id,sourceInTick:0,sourceOutTick:sec}));
  for(const take of takes)write({type:"addShotTake",take});
  const picture:TimelineDocument={...empty,tracks:[
   {id:"v",kind:"video",clips:takes.map((take,i)=>({id:take.shotId,shotId:take.shotId,takeId:take.id,assetId:take.assetId,sourceInTick:0,sourceOutTick:sec,timelineStartTick:i*sec}))},
   {id:"bed",kind:"audio",clips:[{id:"amb",assetId:ambience.id,sourceInTick:0,sourceOutTick:sec/2,timelineStartTick:12*tick,gain:1,audioRole:"ambience"}]}]};
  for(const take of takes)write({type:"adoptShotTake",takeId:take.id,timeline:picture});
  write({type:"setShotLock",shotId:"C",locked:true});
  const makeBinding=(i:number,start:number)=>({clipId:shotIds[i]!,shotId:shotIds[i]!,assetId:videos[i]!.id,sceneId:sceneIds[i]!,cameraId:"camera-"+sceneIds[i],
   sourceInTick:0,sourceOutTick:sec,performanceInTick:start,performanceOutTick:start+sec});
  write({type:"setSceneStage",stage:stageWorld("s1",0,2*sec),bindings:[makeBinding(0,0),makeBinding(1,sec)]});
  write({type:"setSceneStage",stage:stageWorld("s2",8,sec),bindings:[makeBinding(2,0)]});
  const doc:SubtitleDocument={version:1,language:"zh-CN",lines:[{id:"line-C",beatId:"beat-2",shotId:"C",takeId:"take-C",originClipId:"C",videoAssetId:videos[2]!.id,
   sourceInTick:8*tick,sourceOutTick:20*tick,sourceText:"再见。",variants:[{language:"zh-CN",text:"再见。",revision:0,manual:true,voice:{assetId:voice.id,sourceInTick:0,sourceOutTick:sec/4}}]}]};
  write({type:"setEpisodeSubtitles",episodeId:"e",document:doc});
  const range={startFrame:60,endFrame:90},options={width:320,height:180,revision:"synthetic-guide-before-reorder",basisVersion:2 as const};
  const current=repo.snapshot(),basisSha256=stageGuideBasis(current.stage,compileTimeline(current.timeline),range,options);
  // A historical control-bound candidate using actual local marker bytes, not a real generation request.
  write({type:"addShotTake",take:{...basis,id:"guided-C",shotId:"C",assetId:videos[3]!.id,sourceInTick:0,sourceOutTick:sec,stageGuide:{range,options,basisSha256}}});
  return {project,sources,doc,range,options,basisSha256};
 }finally{repo.close();}
}
it("real App reorder keeps the selected placement and offset, arbitrary cross-scene move is one Undo, source-bound evidence and audio stay correct",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"f05-reorder-")),savedFont=process.env.AIVORA_V4_SUBTITLE_FONT;
 process.env.AIVORA_V4_SUBTITLE_FONT=resolve("resources/fonts/NotoSansCJK-Regular.ttc");
 let listen!:(event:{data:WorkerEnvelope})=>void;
 const pending=new Map<string,{resolve(r:WorkerResponse):void;reject(e:Error):void}>();
 const savedPort=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof listen)=>listen=fn,postMessage:(r:WorkerEvent)=>{
  if("ready" in r)return;const entry=pending.get(r.id);pending.delete(r.id);if(r.ok)entry?.resolve(r.response);else entry?.reject(Error(r.error));
 }}});
 try{await import("../app/worker");}finally{if(savedPort)Object.defineProperty(process,"parentPort",savedPort);else Reflect.deleteProperty(process,"parentPort");}
 const send=(request:WorkerRequest)=>new Promise<WorkerResponse>((resolve,reject)=>{const id=randomUUID();pending.set(id,{resolve,reject});listen({data:{id,request}});});
 const snapshot=async()=>{const r=await send({kind:"snapshot"});if(r.kind!=="project")throw Error("snapshot");return r.snapshot;};
 const fixture=await seed(dir);
 const opened=await send({kind:"open",directory:fixture.project});if(opened.kind!=="project")throw Error("open");
 await send({kind:"edit",projectId:opened.snapshot.project.id,revision:opened.snapshot.revision,operationId:randomUUID(),edit:{type:"applySubtitleVoiceTracks"}});
 const initial=await snapshot();await send({kind:"close"});
 expect(initial.production.takeSelections.find(t=>t.shotId==="C")).toMatchObject({takeId:"take-C",locked:true});
 const container=document.createElement("div");document.body.append(container);const root=createRoot(container);const prior=window.aivoraV4;
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const ordered=(s:Snapshot)=>s.timeline.tracks.find(t=>t.kind==="video")!.clips.map(c=>c.id);
 const stableClips=(s:Snapshot)=>s.timeline.tracks.find(t=>t.kind==="video")!.clips.map(({timelineStartTick:_start,...c})=>c).sort((a,b)=>a.id.localeCompare(b.id));
 const history=(s:Snapshot)=>{expect(stableClips(s)).toEqual(stableClips(initial));expect(s.scenes).toEqual(initial.scenes);expect(s.shots).toEqual(initial.shots);expect(s.film).toEqual(initial.film);
  expect(s.production.takes).toEqual(initial.production.takes);expect(s.production.takeSelections).toEqual(initial.production.takeSelections);
  expect(s.production.subtitleDocuments).toEqual(initial.production.subtitleDocuments);expect(s.assets).toEqual(initial.assets);expect(s.stage).toEqual(initial.stage);
  expect(s.timeline.tracks.find(t=>t.id==="bed")).toEqual(initial.timeline.tracks.find(t=>t.id==="bed"));assertAppliedSubtitleVoices(s.timeline,fixture.doc,s.assets);};
 const buttons=(text:string)=>Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(b=>b.textContent===text||b.getAttribute("aria-label")===text)!;
 let n=0,reorderCount=0,held:Promise<void>|undefined,release:(()=>void)|undefined,latestFramePath="";
 const inFlight=new Set<Promise<unknown>>();
 const actual=async(request:DesktopRequest):Promise<DesktopResponse>=>{
  if(request.kind==="reopen"){const r=await send({kind:"open",directory:fixture.project});if(r.kind!=="project")throw Error("open");return r;}
  if(request.kind==="edit"||request.kind==="snapshot"||request.kind==="close"){
   if(request.kind==="edit"&&request.edit.type==="reorder"){reorderCount++;if(held)await held;}
   const r=await send(request);if(r.kind!=="project"&&r.kind!=="closed")throw Error("project");return r;
  }
  if(request.kind==="frame"){const r=await send({...request,outputPath:join(dir,"frame-"+n+++".png")});if(r.kind!=="frame")throw Error("frame");latestFramePath=r.path;return {...r,url:pathToFileURL(r.path).href};}
  throw Error("unexpected request "+request.kind);
 };
 window.aivoraV4={request:request=>{const p=actual(request);inFlight.add(p);void p.then(()=>inFlight.delete(p),()=>inFlight.delete(p));return p;}};
 async function drain(){do{await Promise.allSettled([...inFlight]);await Promise.resolve();}while(inFlight.size);}
 const click=async(b:HTMLButtonElement)=>{expect(b.disabled).toBe(false);await React.act(async()=>{b.click();await drain();});};
 const focus=(id:string,frame:number,sourceTick:number)=>{
  expect(container.querySelector('[data-testid="timeline-clips"] button.selected')?.getAttribute("aria-label")).toBe("时间线 "+id);
  expect(container.querySelector('[data-testid="current-frame"]')?.getAttribute("data-frame")).toBe(String(frame));
  expect(container.querySelector('[data-testid="current-frame"]')?.getAttribute("data-source-tick")).toBe(String(sourceTick));
 };
 const changeInput=(name:string,value:string)=>{const el=container.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(el,value);el.dispatchEvent(new Event("input",{bubbles:true}));return el;};
 async function seek(frame:number,wait=true){
  let el!:HTMLInputElement;
  await React.act(async()=>{el=changeInput("主时间码（非丢帧）",`00:00:${String(Math.floor(frame/30)).padStart(2,"0")}:${String(frame%30).padStart(2,"0")}`);});
  await React.act(async()=>{el.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}));if(wait)await drain();});
 }
 const exportMovie=async(s:Snapshot,name:string)=>{
  const outputPath=join(dir,name+".mp4");const r=await send({kind:"export",projectId:s.project.id,revision:s.revision,outputPath});expect(r.kind).toBe("export");return outputPath;
 };
 const checkedPcm=async(s:Snapshot,cPosition:number,name:string)=>{
  const plan=compileTimeline(s.timeline),voice=plan.audioSpans.find(span=>span.trackId==="subtitle-voice:line-C")!;
  expect(voice.timelineStartTick).toBe(cPosition*sec+8*tick);
  const path=join(dir,name+".wav");await renderPcm(plan,id=>join(fixture.project,s.assets.find(a=>a.id===id)!.relativePath),path,tools);
  const raw=pcm(path),expected=Buffer.alloc(144000*8),start=cPosition*48000+8*1600;
  for(let i=0;i<144000;i++){const value=(i>=19200&&i<43200 ? .0625 : 0)+(i>=start&&i<start+12000 ? .25 : 0);expected.writeFloatLE(value,i*8);expected.writeFloatLE(value,i*8+4);}
  expect(raw.equals(expected)).toBe(true);
 };
 try{
  await React.act(async()=>root.render(React.createElement(App)));await click(buttons("重新打开"));await click(container.querySelector('nav[aria-label="制作阶段"] button:last-child') as HTMLButtonElement);
  const before=await snapshot(),beforePlan=compileTimeline(before.timeline);
  expect(ordered(before)).toEqual(["A","B","C"]);await checkedPcm(before,2,"original");
  const beforeMovie=await exportMovie(before,"original");expect(ids(beforeMovie)).toEqual(Array.from({length:90},(_,i)=>i+1));
  const jump=buttons("定位预览帧");
  let tc!: HTMLInputElement;
  await React.act(async()=>{tc=changeInput("主时间码（非丢帧）","00:00:01:12");tc.focus();});
  await React.act(async()=>{jump.focus();});
  await click(jump);
  focus("B",42,12*tick);
  expect(ids(latestFramePath)).toEqual([43]);
  await React.act(async()=>{tc.focus();changeInput("主时间码（非丢帧）","00:00:03:00");});
  await click(jump);
  expect(tc.validity.valid).toBe(false);
  focus("B",42,12*tick);
  const beforeCaption=captionPixels(beforeMovie,72),beforeClear=captionPixels(beforeMovie,12);expect(beforeCaption).toBeGreaterThan(12);expect(beforeClear).toBe(0);
  await seek(72);focus("C",72,12*tick);expect(ids(latestFramePath)).toEqual([73]);const stageBefore=sampleStageFrame(before.stage,beforePlan,72)!;
  await click(buttons("← 前移"));let s=await snapshot();expect(ordered(s)).toEqual(["A","C","B"]);focus("C",42,12*tick);expect(ids(latestFramePath)).toEqual([73]);expect(s.revision).toBe(before.revision+1);history(s);
  await click(buttons("← 前移"));s=await snapshot();expect(ordered(s)).toEqual(["C","A","B"]);focus("C",12,12*tick);expect(ids(latestFramePath)).toEqual([73]);expect(s.revision).toBe(before.revision+2);history(s);
  for(const invalid of ["0","1.5","4"]){await React.act(async()=>changeInput("片段目标序位",invalid));expect(buttons("移动到序位").disabled).toBe(true);expect(await snapshot()).toEqual(s);}
  await React.act(async()=>changeInput("片段目标序位","3"));await click(buttons("移动到序位"));s=await snapshot();expect(ordered(s)).toEqual(["A","B","C"]);focus("C",72,12*tick);expect(s.revision).toBe(before.revision+3);history(s);
  await click(buttons("撤销"));s=await snapshot();expect(ordered(s)).toEqual(["C","A","B"]);focus("B",72,12*tick);history(s);
  await click(buttons("重做"));s=await snapshot();expect(ordered(s)).toEqual(["A","B","C"]);focus("C",72,12*tick);
  await React.act(async()=>changeInput("片段目标序位","1"));await click(buttons("移动到序位"));s=await snapshot();expect(ordered(s)).toEqual(["C","A","B"]);focus("C",12,12*tick);history(s);

  // User seeks while one reorder awaits IPC. The older focus must never take the playhead back.
  held=new Promise<void>(resolve=>release=resolve);
  await React.act(async()=>buttons("后移 →").click());
  await seek(75,false);focus("B",75,15*tick);
  release!();held=undefined;await React.act(async()=>drain());
  s=await snapshot();expect(ordered(s)).toEqual(["A","C","B"]);focus("B",75,15*tick);history(s);
  await click(buttons("撤销"));s=await snapshot();expect(ordered(s)).toEqual(["C","A","B"]);focus("B",75,15*tick);history(s);
  const plan=compileTimeline(s.timeline),stageAfter=sampleStageFrame(s.stage,plan,12)!;
  expect(stageAfter).toMatchObject({sceneId:stageBefore.sceneId,clipId:stageBefore.clipId,shotId:stageBefore.shotId,sourceTick:stageBefore.sourceTick,performanceTick:stageBefore.performanceTick,camera:stageBefore.camera,objects:stageBefore.objects});
  expect(compileSubtitles(fixture.doc,plan).cues[0]).toMatchObject({lineId:"line-C",startTick:8*tick,endTick:20*tick});
  expect(stageGuideBasis(s.stage,plan,fixture.range,fixture.options)).not.toBe(fixture.basisSha256);
  await expect(send({kind:"edit",projectId:s.project.id,revision:s.revision,operationId:randomUUID(),edit:{type:"adoptShotTake",takeId:"guided-C",subtitleReanchorReviewed:true}})).rejects.toThrow("舞台指导依据");
  expect(await snapshot()).toEqual(s);
  await checkedPcm(s,0,"reordered");const movie=await exportMovie(s,"reordered");
  expect(ids(movie)).toEqual([...Array.from({length:30},(_,i)=>61+i),...Array.from({length:60},(_,i)=>1+i)]);
  const afterCaption=captionPixels(movie,12),afterClear=captionPixels(movie,72);expect(afterCaption).toBeGreaterThan(12);expect(afterClear).toBe(0);
  const audio=pcm(movie);expect(audio.readFloatLE(16000*8)).toBeCloseTo(.25,2);expect(audio.readFloatLE(30000*8)).toBeCloseTo(.0625,2);expect(Math.abs(audio.readFloatLE(120000*8))).toBeLessThan(.002);
  await click(buttons("关闭工程"));await click(buttons("重新打开"));await click(container.querySelector('nav[aria-label="制作阶段"] button:last-child') as HTMLButtonElement);
  const reopened=await snapshot();expect(reopened).toEqual(s);focus("C",0,0);history(reopened);
  for(const asset of reopened.assets)expect(readFileSync(join(fixture.project,asset.relativePath))).toEqual(fixture.sources.get(asset.id));
  // Use the ordinary clip buttons, not a second ordering UI. HappyDOM has no
  // layout; the explicit geometry is only the event fixture, not a media mock.
  const dragButton=(id:string)=>buttons("时间线 "+id);
  const eventFor=(kind:string,data:DataTransfer,x=0)=>{const event=new DragEvent(kind,{bubbles:true,cancelable:true,clientX:x});
   Object.defineProperties(event,{dataTransfer:{value:data},clientX:{value:x}});return event;};
  const dragStart=async(id:string)=>{const b=dragButton(id),data=new DataTransfer();expect(b.getAttribute("draggable")).toBe("true");
   await React.act(async()=>{b.dispatchEvent(eventFor("dragstart",data));});return data;};
  const dragOver=async(id:string,edge:"before"|"after",data:DataTransfer)=>{
   const b=dragButton(id),bounds=vi.spyOn(b,"getBoundingClientRect").mockReturnValue(new DOMRect(20,0,100,50));
   const x=edge==="before"?35:105;
   try{await React.act(async()=>{b.dispatchEvent(eventFor("dragover",data,x));});}finally{bounds.mockRestore();}
   return b.getAttribute("data-drop-edge");
  };
  const dragEnd=async(id:string,data:DataTransfer)=>React.act(async()=>{dragButton(id).dispatchEvent(eventFor("dragend",data));});
  const drop=async(id:string,edge:"before"|"after",data:DataTransfer,duplicate=false)=>{
   const b=dragButton(id),bounds=vi.spyOn(b,"getBoundingClientRect").mockReturnValue(new DOMRect(20,0,100,50));
   const x=edge==="before"?35:105;
   try{await React.act(async()=>{b.dispatchEvent(eventFor("drop",data,x));if(duplicate)b.dispatchEvent(eventFor("drop",data,x));await drain();});}
   finally{bounds.mockRestore();}
  };
  await seek(12);focus("C",12,12*tick);
  let revision=reopened.revision,commands=reorderCount;
  let data=await dragStart("C");
  // The first boundary before A is already C's position: no highlight or edit.
  expect(await dragOver("A","before",data)).toBeNull();await drop("A","before",data);await dragEnd("C",data);
  expect(await snapshot()).toEqual(reopened);expect(reorderCount).toBe(commands);
  // Cancellation/outside drop cannot commit even after a valid highlighted target.
  data=await dragStart("C");expect(await dragOver("B","after",data)).toBe("after");
  await dragEnd("C",data);expect(dragButton("B").getAttribute("data-drop-edge")).toBeNull();
  await drop("B","after",data);expect(await snapshot()).toEqual(reopened);expect(reorderCount).toBe(commands);
  // Payload not matching this window's active drag is ignored (no external drop).
  data=await dragStart("C");data.setData("application/x-aivora-clip","other");
  await drop("B","after",data);expect(await snapshot()).toEqual(reopened);expect(reorderCount).toBe(commands);

  data=await dragStart("C");expect(await dragOver("B","after",data)).toBe("after");
  // Repeated drop events for one gesture cannot issue two edits, even before reply.
  await drop("B","after",data,true);await dragEnd("C",data);let dragged=await snapshot();
  expect(dragged.revision).toBe(++revision);expect(reorderCount).toBe(++commands);
  expect(ordered(dragged)).toEqual(["A","B","C"]);focus("C",72,12*tick);expect(ids(latestFramePath)).toEqual([73]);history(dragged);
  await checkedPcm(dragged,2,"drag-right");const rightMovie=await exportMovie(dragged,"drag-right");expect(ids(rightMovie)).toEqual(ids(beforeMovie));
  expect(captionPixels(rightMovie,72)).toBeGreaterThan(12);expect(captionPixels(rightMovie,12)).toBe(0);
  await click(buttons("撤销"));let restored=await snapshot();expect(restored.revision).toBe(++revision);expect(ordered(restored)).toEqual(["C","A","B"]);history(restored);
  await click(buttons("重做"));dragged=await snapshot();expect(dragged.revision).toBe(++revision);expect(ordered(dragged)).toEqual(["A","B","C"]);history(dragged);
  await seek(72);data=await dragStart("C");expect(await dragOver("A","before",data)).toBe("before");
  await drop("A","before",data);await dragEnd("C",data);dragged=await snapshot();
  expect(dragged.revision).toBe(++revision);expect(reorderCount).toBe(++commands);
  expect(ordered(dragged)).toEqual(["C","A","B"]);focus("C",12,12*tick);expect(ids(latestFramePath)).toEqual([73]);history(dragged);
  await checkedPcm(dragged,0,"drag-left");const leftMovie=await exportMovie(dragged,"drag-left");expect(ids(leftMovie)).toEqual(ids(movie));
  expect(captionPixels(leftMovie,12)).toBeGreaterThan(12);expect(captionPixels(leftMovie,72)).toBe(0);

  // Changing project revision before drop invalidates the gesture, not the
  // current operation. An Undo is an actual Worker revision, not a fake prop.
  data=await dragStart("C");expect(await dragOver("B","after",data)).toBe("after");
  await click(buttons("撤销"));restored=await snapshot();expect(restored.revision).toBe(++revision);
  expect(ordered(restored)).toEqual(["A","B","C"]);expect(await dragOver("A","before",data)).toBeNull();
  await drop("A","before",data);expect(await snapshot()).toEqual(restored);expect(reorderCount).toBe(commands);
  await click(buttons("重做"));dragged=await snapshot();expect(dragged.revision).toBe(++revision);expect(ordered(dragged)).toEqual(["C","A","B"]);history(dragged);

  // A more recent user seek DURING the drag must not be replaced by its old
  // drag-start focus (the existing held-IPC test above covers after submission).
  await seek(12);data=await dragStart("C");await seek(75);focus("B",75,15*tick);
  expect(await dragOver("B","after",data)).toBe("after");await drop("B","after",data);dragged=await snapshot();
  expect(dragged.revision).toBe(++revision);expect(reorderCount).toBe(++commands);expect(ordered(dragged)).toEqual(["A","B","C"]);
  focus("C",75,15*tick);history(dragged);
  await click(buttons("撤销"));dragged=await snapshot();expect(dragged.revision).toBe(++revision);expect(ordered(dragged)).toEqual(["C","A","B"]);

  // Dragging a nonselected placement targets that placement (its offset is
  // zero rather than a fabricated offset from the current selected picture).
  await seek(12);data=await dragStart("B");expect(await dragOver("C","before",data)).toBe("before");
  await drop("C","before",data);dragged=await snapshot();expect(dragged.revision).toBe(++revision);expect(reorderCount).toBe(++commands);
  expect(ordered(dragged)).toEqual(["B","C","A"]);focus("B",0,0);expect(ids(latestFramePath)).toEqual([31]);history(dragged);
  await click(buttons("撤销"));dragged=await snapshot();expect(dragged.revision).toBe(++revision);expect(ordered(dragged)).toEqual(["C","A","B"]);
  // Real transition contract: create a valid incoming transition C -> A using
  // actual spare frames, then try inserting B between this inseparable pair.
  await seek(42);await React.act(async()=>changeInput("源起点帧","2"));
  await click(buttons("应用裁切"));await click(buttons("应用入镜叠化"));
  const withTransition=await snapshot(),transition=compileTimeline(withTransition.timeline).transitions[0];
  expect(transition).toMatchObject({leftClipId:"C",rightClipId:"A",frames:2});
  data=await dragStart("B");expect(await dragOver("A","before",data)).toBeNull();await drop("A","before",data);await dragEnd("B",data);
  expect(await snapshot()).toEqual(withTransition);expect(reorderCount).toBe(commands);
  await click(buttons("撤销"));await click(buttons("撤销"));dragged=await snapshot();history(dragged);
  expect(ordered(dragged)).toEqual(["C","A","B"]);
  await click(buttons("关闭工程"));await click(buttons("重新打开"));await click(container.querySelector('nav[aria-label="制作阶段"] button:last-child') as HTMLButtonElement);
  expect(await snapshot()).toEqual(dragged);focus("C",0,0);
  for(const asset of dragged.assets)expect(readFileSync(join(fixture.project,asset.relativePath))).toEqual(fixture.sources.get(asset.id));
  console.log(JSON.stringify({realDragHandlers:true,edgeBeforeAfter:true,crossScene:true,oneCommandPerDrop:true,cancelOutsideNoop:true,foreignPayloadRejected:true,staleRevisionRejected:true,newerSeekDuringDrag:true,nonselectedOwnPlacement:true,transitionRejected:true,picturePcmVerified:true,reopened:true}));
  console.log(JSON.stringify({actualAppAndWorker:true,nativeWindow:false,frames:90,pcmSamples:144000,offsetFrame:12,captionPixels:{before:beforeCaption,beforeClear,after:afterCaption,afterClear},arbitraryOneUndo:true,newerSeekWins:true,sourceSubtitleVoiceAndStagePreserved:true,oldGuideRejected:true,reopen:true}));
 }finally{release?.();await React.act(async()=>root.unmount());container.remove();window.aivoraV4=prior;vi.unstubAllGlobals();await send({kind:"close"}).catch(()=>{});
  if(savedFont===undefined)delete process.env.AIVORA_V4_SUBTITLE_FONT;else process.env.AIVORA_V4_SUBTITLE_FONT=savedFont;
  rmSync(dir,{recursive:true,force:true});}
},60000);
