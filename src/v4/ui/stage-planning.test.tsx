// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {mkdtemp,readFile,rm,stat} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID,createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {expect,it,vi} from "vitest";
import {StageView} from "./StageView";
import {DirectorPanel} from "./DirectorPanel";
import {currentDirectorProposal} from "../film";
import {compileTimeline} from "../timeline";
import {sampleStageFrame} from "../stage";
import {createStageProposal,plannedStageBinding,samplePlannedStage,setPlannedCameraPose,stagePlanningContext,suggestBlocking} from "../stage/planning";
import {renderPcm,previewFrame} from "../media";
import type {WorkerEnvelope,WorkerEvent,WorkerRequest,WorkerResponse,RevisionEdit} from "../app/contracts";

const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
async function transport(){
 let listener!:(event:{data:WorkerEnvelope})=>void,answer!:(r:WorkerEvent)=>void;
 const saved=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof listener)=>{listener=fn;},postMessage:(r:WorkerEvent)=>{if(!("ready" in r))answer(r);}}});
 try{await import("../app/worker");}finally{if(saved)Object.defineProperty(process,"parentPort",saved);else Reflect.deleteProperty(process,"parentPort");}
 return (request:WorkerRequest)=>new Promise<WorkerResponse>((resolve,reject)=>{const id=randomUUID();answer=r=>{if("ready" in r||r.id!==id)reject(Error("Unexpected reply"));else if(r.ok)resolve(r.response);else reject(Error(r.error));};listener({data:{id,request}});});
}
function ff(args:string[]){const p=spawnSync(tools.ffmpegPath,["-nostdin","-v","error","-threads","1","-filter_threads","1",...args],{windowsHide:true,maxBuffer:32*1024*1024});if(p.status!==0)throw Error(p.stderr.toString());return p.stdout;}
const T=240000,period=8000,texts=["阿宁从门边走向桌前。","阿明转头看向阿宁。","阿明：钥匙在桌上。","小陈在庭院里停下。"];
it("approved screenplay → genuine provisional same-scene blocking → explicit equal-length media binding, with real Worker, React, decoded media and no provider",async()=>{
 const path=await mkdtemp(join(tmpdir(),"aivora-stage-plan-")),send=await transport(),container=document.createElement("div");
 document.body.append(container);const root=createRoot(container);vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const project=(r:WorkerResponse)=>{if(r.kind!=="project")throw Error("Expected project");return r.snapshot;};
 let s=project(await send({kind:"new",directory:join(path,"project"),title:"场次调度",fixture:false,size:"360"}));
 const scope=()=>({projectId:s.project.id,revision:s.revision});
 const edit=async(edit:RevisionEdit)=>{s=project(await send({kind:"edit",...scope(),edit,operationId:randomUUID()}));};
 const rejected=async(command:RevisionEdit,pattern:RegExp)=>{await expect(edit(command)).rejects.toThrow(pattern);expect(project(await send({kind:"snapshot"}))).toEqual(s);};
 const noop=()=>{};let pending:Promise<void>|undefined;
 const uiEdit=(command:RevisionEdit)=>{pending=edit(command);};
 const director=async()=>React.act(async()=>root.render(React.createElement(DirectorPanel,{snapshot:s,busy:false,onProject:noop,edit:uiEdit,rendering:"",renderAnimatic:noop,importGuideAudio:noop,cancel:noop,onEditing:noop})));
 const stage=async(frame:number)=>React.act(async()=>root.render(React.createElement(StageView,{snapshot:s,plan:compileTimeline(s.timeline),frame,busy:false,edit:uiEdit})));
 const button=(name:string)=>Array.from(container.querySelectorAll("button")).find(x=>x.textContent===name)!;
 const click=async(name:string)=>{const b=button(name);expect(b,name).toBeTruthy();expect(b.disabled,name).toBe(false);await React.act(async()=>{b.click();if(pending)await pending;pending=undefined;});};
 const choose=async(label:string,text:string)=>{const select=container.querySelector<HTMLSelectElement>('select[aria-label="'+label+'"]')!;
  const option=Array.from(select.options).find(o=>o.textContent===text||o.textContent?.includes(text));expect(option,label+" "+text).toBeTruthy();
  await React.act(async()=>{select.value=option!.value;select.dispatchEvent(new Event("change",{bubbles:true}));});
 };
 const source=(id:string)=>join(path,"project",s.assets.find(a=>a.id===id)!.relativePath);
 const pcm=async(name:string)=>{const p=join(path,name+".wav");await renderPcm(compileTimeline(s.timeline),source,p,tools);return ff(["-i",p,"-c:a","pcm_f32le","-f","f32le","-"]);};
 try{
  await edit({type:"editScript",scriptText:texts.join("\n")});
  const sceneId="room",episodeId=s.episodes[0]!.id;
  await edit({type:"setFilmOutline",outline:{id:"outline",scriptRevision:s.film.scriptRevision,
   scenes:[{id:sceneId,episodeId,title:"室内",locationId:"location"},{id:"garden",episodeId,title:"庭院",locationId:"garden-location"}],
   entities:[{id:"a",kind:"character",name:"阿宁"},{id:"b",kind:"character",name:"阿明"},{id:"c",kind:"character",name:"小陈"},{id:"door",kind:"prop",name:"门"},{id:"table",kind:"prop",name:"桌"},{id:"key",kind:"prop",name:"钥匙"},{id:"location",kind:"location",name:"室内"},{id:"garden-location",kind:"location",name:"庭院"}],
   beats:texts.map((text,i)=>({id:"beat-"+i,sceneId:i<3?sceneId:"garden",kind:i===2?"dialogue":"action",
    text:i===2?text.slice("阿明：".length):text,sourceStart:texts.slice(0,i).join("").length+i,sourceEnd:texts.slice(0,i+1).join("").length+i,
    ...(i===2?{speakerId:"b"}:{}),characterIds:i===0?["a"]:i===1?["a","b"]:i===2?["b"]:["c"],props:i===0?["door","table"]:i===2?["table","key"]:[]}))
  }});
  const refs=["blue","green"].map(c=>join(path,c+".png"));
  for(const [i,color] of ["blue","green"].entries())ff(["-f","lavfi","-i","color="+color+":s=64x64","-frames:v","1","-threads","1",refs[i]!]);
  s=project(await send({kind:"import",...scope(),paths:refs,mediaKind:"reference"}));
  for(const asset of s.assets)await edit({type:"addAssetCandidate",entityId:"a",assetId:asset.id,role:"face"});
  await edit({type:"adoptAssetCandidate",candidateId:s.film.candidates[0]!.id});
  await edit({type:"proposeDirector"});
  let proposal=s.film.proposals.at(-1)!;expect(proposal.shots).toHaveLength(4);
  for(const [i,seconds] of [8,12,4,3].entries()){
   await edit({type:"adjustProposal",proposalId:proposal.id,shotId:proposal.shots[i]!.id,durationTick:seconds*T});proposal=s.film.proposals.at(-1)!;
  }
  await edit({type:"adoptDirectorProposal",proposalId:proposal.id});expect(currentDirectorProposal(s.film)?.id).toBe(proposal.id);
  const initial=s,context=stagePlanningContext(s,sceneId);
  expect(context.durationTick).toBe(24*T);expect(context.ranges.map(r=>[r.performanceInTick,r.performanceOutTick])).toEqual([[0,8*T],[8*T,20*T],[20*T,24*T]]);
  expect(context.chosen).toHaveLength(1);expect(context.entities.map(e=>e.id)).toEqual(["a","b","door","table","key"]);
  const unreviewed=createStageProposal(context,randomUUID);await rejected({type:"setSceneStage",stage:unreviewed},/明确确认/);
  // Exact reversals of manually editable position and target would put the
  // actual interpolated camera at its look point on the middle frame.
  const originalCamera=unreviewed.cameras[0]!,originalKey=originalCamera.keyframes[0]!;
  expect(()=>setPlannedCameraPose(unreviewed,originalCamera.id,{tick:2*period,position:originalKey.target,target:originalKey.position})).toThrow(/机位.*注视点/);
  // Independently witnessed legal decimal endpoints. Actual frame 1 blends
  // both X coordinates to -2.8, even though the computed root had rounded
  // to 0.5000000000000006. Do not use a fixed physical separation threshold.
  const decimalStart={tick:0,position:[-4,1,0] as [number,number,number],target:[-3.9,1,0] as [number,number,number]},
   decimalEnd={tick:2*period,position:[-1.6,1,0] as [number,number,number],target:[-1.7,1,0] as [number,number,number]};
  const decimalStartStage=setPlannedCameraPose(unreviewed,originalCamera.id,decimalStart);
  expect(()=>setPlannedCameraPose(decimalStartStage,originalCamera.id,decimalEnd)).toThrow(/机位.*注视点/);
  const nearEnd={...decimalEnd,target:[-1.7,1,.01] as [number,number,number]};
  const near=setPlannedCameraPose(decimalStartStage,originalCamera.id,nearEnd);
  const nearSample=samplePlannedStage(near,1,period)!.camera;
  expect(Math.hypot(...nearSample.position.map((p,j)=>p-nearSample.target[j]!))).toBeCloseTo(.005,10);
  const wrongSite={...unreviewed,objects:[...unreviewed.objects,{...unreviewed.objects[0]!,id:"cross",entityId:"c"}]};
  await rejected({type:"setSceneStage",stage:wrongSite,planReviewed:true},/依据已变化/);
  expect(()=>suggestBlocking(unreviewed,context.cues[0]!,unreviewed.objects[0]!.id,"turn-to","outside")).toThrow(/同场/);
  await director();
  await click("生成场次调度草案");
  const preview=()=>container.querySelector<HTMLElement>('[data-testid="planned-stage-sample"]')!;
  expect(preview().textContent).toContain("计划预演 · 非实际回片");
  expect(compileTimeline(s.timeline).totalFrames).toBe(0);expect(project(await send({kind:"snapshot"}))).toEqual(initial);
  // The user chooses a specific authored move and target in the action beat, not a text parser.
  await choose("调度对象","阿宁");await choose("调度目标","桌");await click("在此卡点试排动作");
  await choose("调度节拍","阿明转头");await choose("调度对象","阿明");await choose("调度动作","转向目标");await choose("调度目标","阿宁");await click("在此卡点试排动作");
  // An exact current-frame camera edit uses the existing scene keyframes.
  const camForm=container.querySelector<HTMLInputElement>('input[aria-label="机位 Y"]')!.form!;
  await React.act(async()=>{camForm.querySelector<HTMLInputElement>('input[aria-label="机位 Y"]')!.value="4";camForm.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));});
  expect(project(await send({kind:"snapshot"}))).toEqual(initial); // no draft writes
  await click("确认保存场次调度");await director();
  const approved=s.stage.worlds[0]!;
  expect(s.revision).toBe(initial.revision+1);expect(s.timeline).toEqual(initial.timeline);expect(s.production).toEqual(initial.production);expect(s.film).toEqual(initial.film);expect(s.assets).toEqual(initial.assets);
  expect(approved.durationTick).toBe(24*T);expect(s.stage.bindings).toEqual([]);
  expect(approved.objects.map(o=>o.entityId)).toEqual(["a","b","door","table","key"]);
  expect(approved.cameras).toHaveLength(3);expect(approved.landmarks[0]!.name).toBe("室内 · 代理边界");
  const sample=(frame:number)=>samplePlannedStage(approved,frame,period)!;
  const pose=(frame:number,id:string)=>sample(frame).objects.find(o=>o.entityId===id)!;
  const firstEnd=context.cues[0]!.endTick/period,turnEnd=context.cues[1]!.endTick/period;
  expect(pose(0,"a").position).not.toEqual(pose(firstEnd-1,"a").position);
  expect(pose(Math.floor(firstEnd/2),"a").position).not.toEqual(pose(firstEnd-1,"a").position);
  expect(pose(239,"a").position).toEqual(pose(240,"a").position);
  expect(pose(240,"b").rotation).not.toEqual(pose(turnEnd-1,"b").rotation);
  expect(sample(239).camera.id).not.toBe(sample(240).camera.id);expect(sample(599).camera.id).not.toBe(sample(600).camera.id);
  expect(sample(turnEnd-1).camera.position[1]).toBe(4);
  expect([0,120,239,240,420,599,600,719].map(frame=>sample(frame).performanceTick)).toEqual([0,120,239,240,420,599,600,719].map(f=>f*period));
  expect(approved.landmarks).toEqual(sample(420).landmarks);expect(sample(719).shotId).toBe(proposal.shots[2]!.id);
  await edit({type:"undo"});expect(s.stage).toEqual(initial.stage);await edit({type:"redo"});expect(s.stage.worlds[0]).toEqual(approved);
  await send({kind:"close"});s=project(await send({kind:"open",directory:join(path,"project")}));expect(s.stage.worlds[0]).toEqual(approved);
  const other=stagePlanningContext(s,"garden");expect(other.entities.map(x=>x.id)).toEqual(["c"]);
  expect(other.ranges[0]!.performanceInTick).toBe(0);expect(createStageProposal(other,randomUUID).landmarks[0]!.name).toBe("庭院 · 代理边界");

  // A fresh related adopted face changes only the plan scope, without overwriting
  // the approved trajectory or claiming that the old preview is still current.
  await edit({type:"adoptAssetCandidate",candidateId:s.film.candidates[1]!.id});
  await rejected({type:"setSceneStage",stage:approved,planReviewed:true},/依据已变化/);
  expect(s.stage.worlds[0]).toEqual(approved);await edit({type:"undo"});

  // Actual takes with precise 8/12/4 s media; one ordinary independent audio.
  const videos=["red","green","blue"].map(c=>join(path,c+".mp4"));
  for(const [i,color] of ["red","green","blue"].entries())ff(["-f","lavfi","-i",`color=${color}:s=64x64:r=30:d=${[8,12,4][i]}`,"-an","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",videos[i]!]);
  const voice=join(path,"voice.wav");ff(["-f","lavfi","-i","sine=frequency=620:duration=4:sample_rate=48000","-c:a","pcm_f32le",voice]);
  s=project(await send({kind:"import",...scope(),paths:videos}));
  s=project(await send({kind:"import",...scope(),paths:[voice],mediaKind:"audio"}));
  for(const [i,shot] of proposal.shots.slice(0,3).entries()){
   await edit({type:"assignVideo",shotId:shot.id,assetId:s.assets.find(a=>a.name===["red.mp4","green.mp4","blue.mp4"][i])!.id});
   await edit({type:"setVideoAudio",clipId:shot.id,audio:{participation:"mute"}});
  }
  await edit({type:"addAudio",assetId:s.assets.find(a=>a.kind==="audio")!.id,timelineStartTick:7*T,audioRole:"ambience",gain:.625});
  await edit({type:"setShotLock",shotId:proposal.shots[0]!.id,locked:true});
  const before=s,originalPcm=await pcm("before");
  expect(originalPcm.some(x=>x!==0)).toBe(true);expect(compileTimeline(s.timeline).totalFrames).toBe(720);
  const rgb=async(name:string,frame:number)=>{const out=join(path,name+".png"),plan=compileTimeline(s.timeline);await previewFrame(plan,frame,source,out,tools);const raw=ff(["-i",out,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"]);const pixel=(Math.floor(plan.height/2)*plan.width+Math.floor(plan.width/2))*3;return raw.subarray(pixel,pixel+3);};
  const frame239=await rgb("before-239",239),frame240=await rgb("before-240",240);
  expect(frame239[0]).toBeGreaterThan(220);expect(frame240[1]).toBeGreaterThan(100);
  const clips=s.timeline.tracks.find(t=>t.kind==="video")!.clips;
  // Exact same-order, 1× source span and selected take; permission to associate
  // does not mean a generated performance matches this pose.
  for(const frame of [0,240]){await stage(frame);await click("按批准计划关联实际媒体");}
  await edit({type:"trim",clipId:clips[2]!.id,sourceInTick:period,sourceOutTick:4*T});
  expect(()=>plannedStageBinding(s,approved,clips[2]!.id)).toThrow(/等长/);await edit({type:"undo"});
  await edit({type:"reorder",clipIds:[clips[1]!.id,clips[0]!.id,clips[2]!.id]});
  expect(()=>plannedStageBinding(s,approved,clips[2]!.id)).toThrow(/顺序/);await edit({type:"undo"});
  const forged={...plannedStageBinding(s,approved,clips[2]!.id),performanceInTick:19*T};
  await rejected({type:"setStageBinding",binding:forged},/关联不一致/);
  await stage(600);await click("按批准计划关联实际媒体");
  expect(s.timeline).toEqual(before.timeline);expect(s.production).toEqual(before.production);expect(s.assets).toEqual(before.assets);expect(s.film).toEqual(before.film);
  expect(s.stage.worlds[0]).toEqual(approved);expect(s.stage.bindings).toHaveLength(3);
  const linked=s;
  for(const frame of [0,120,239,240,420,599,600,719]){
   const actual=sampleStageFrame(s.stage,compileTimeline(s.timeline),frame)!;
   expect([actual.performanceTick,actual.camera.id,actual.objects]).toEqual([sample(frame).performanceTick,sample(frame).camera.id,sample(frame).objects]);
  }
  expect(await rgb("after-239",239)).toEqual(frame239);expect(await rgb("after-240",240)).toEqual(frame240);
  expect((await pcm("after")).equals(originalPcm)).toBe(true);
  const guide=await send({kind:"stageGuide",...scope(),range:{startFrame:240,endFrame:244},outputPath:join(path,"guide")});
  expect(guide.kind).toBe("stageGuide");
  if(guide.kind==="stageGuide"){expect(guide.guide.frameCount).toBe(4);expect(guide.guide.providerVerified).toBe(false);}
  // Crossing the shared Worker boundary: a genuine authored stage is bound
  // to the actual preceding shot, but the tail receipt is of its adopted V1
  // picture, not the stage proxy. Persist independently of edit history.
  const tailDirectory=join(path,"linked-tail");
  const tail=await send({kind:"continuityReference",...scope(),shotId:proposal.shots[1]!.id,outputPath:tailDirectory});
  if(tail.kind!=="continuityReference"||tail.receipt.version!==2)throw Error("Expected registered V1 tail");
  const originalTail=await readFile(tail.path),originalManifest=await readFile(join(tailDirectory,"manifest.json"));
  expect(originalTail.equals(await readFile(join(path,"after-239.png")))).toBe(true);
  expect(tail.receipt.png.sha256).toBe(createHash("sha256").update(originalTail).digest("hex"));
  expect(tail.receipt.basis).toMatchObject({displayFrame:239,sourceTick:239*period,previous:{takeId:clips[0]!.takeId,assetId:clips[0]!.assetId}});
  expect(tail.receipt.source.index).toBe(239);
  expect(project(await send({kind:"snapshot"}))).toEqual(linked);
  // Real Worker persistence must reject the same decimal keys even if a
  // caller bypasses the draft helper; a genuine 5mm non-zero distance passes.
  const actualCamera=approved.cameras[0]!,invalidWorld={...approved,cameras:approved.cameras.map(c=>c.id===actualCamera.id?{...c,keyframes:[decimalStart,decimalEnd]}:c)};
  await rejected({type:"setSceneStage",stage:invalidWorld},/机位.*注视点/);
  const nearWorld={...invalidWorld,cameras:invalidWorld.cameras.map(c=>c.id===actualCamera.id?{...c,keyframes:[decimalStart,nearEnd]}:c)};
  await edit({type:"setSceneStage",stage:nearWorld});
  const actualNear=sampleStageFrame(s.stage,compileTimeline(s.timeline),1)!.camera;
  expect(Math.hypot(...actualNear.position.map((p,j)=>p-actualNear.target[j]!))).toBeCloseTo(.005,10);
  await stage(1);expect(container.querySelector('[data-testid="stage-sample"]')?.getAttribute("data-frame")).toBe("1");
  const nearGuide=await send({kind:"stageGuide",...scope(),range:{startFrame:0,endFrame:3},outputPath:join(path,"near-guide")});
  expect(nearGuide.kind).toBe("stageGuide");if(nearGuide.kind==="stageGuide")expect(nearGuide.guide.frameCount).toBe(3);
  expect(await send({kind:"continuityCheck",...scope(),referenceId:tail.referenceId})).toMatchObject({kind:"continuityCheck",status:"current",png:tail.receipt.png});
  await edit({type:"undo"});expect(s.stage).toEqual(linked.stage);
  await edit({type:"adoptAssetCandidate",candidateId:s.film.candidates[1]!.id});
  const staleOutput=join(path,"stale-guide");
  await expect(send({kind:"stageGuide",...scope(),range:{startFrame:240,endFrame:244},outputPath:staleOutput})).rejects.toThrow(/依据已变化/);
  await expect(stat(staleOutput)).rejects.toThrow();expect(s.stage).toEqual(linked.stage);
  // New identity reference invalidates the planned-stage guide. It does not
  // change the actual adopted pixel, cut, predecessor take or tail linkage.
  const staleStageSnapshot=s;
  expect(await send({kind:"continuityCheck",...scope(),referenceId:tail.referenceId})).toMatchObject({kind:"continuityCheck",status:"current"});
  expect(project(await send({kind:"snapshot"}))).toEqual(staleStageSnapshot);await edit({type:"undo"});
  // New candidate cameras cannot overwrite previously bound adopted stage.
  await rejected({type:"setSceneStage",stage:createStageProposal(stagePlanningContext(s,sceneId),randomUUID),planReviewed:true},/实际视频关联/);
  const sourceOriginal=await Promise.all(videos.map(p=>readFile(p)));
  for(const [i,id] of ["red.mp4","green.mp4","blue.mp4"].entries())expect(await readFile(source(s.assets.find(a=>a.name===id)!.id))).toEqual(sourceOriginal[i]);
  await edit({type:"undo"});expect(s.stage.bindings).toHaveLength(2);
  await edit({type:"redo"});expect(s.stage).toEqual(linked.stage);
  await send({kind:"close"});s=project(await send({kind:"open",directory:join(path,"project")}));expect(s.stage).toEqual(linked.stage);
  const reopened=s;
  await expect(send({kind:"continuityCheck",...scope(),referenceId:tail.referenceId})).rejects.toThrow(/离开当前工程会话/);
  const opened=await send({kind:"continuityOpen",...scope(),shotId:proposal.shots[1]!.id,manifestPath:join(tailDirectory,"manifest.json")});
  expect(opened).toMatchObject({kind:"continuityOpen",status:"current",referenceId:tail.referenceId,receipt:tail.receipt});
  expect(project(await send({kind:"snapshot"}))).toEqual(reopened);
  expect(s.production).toEqual(linked.production);expect(s.film).toEqual(linked.film);expect(s.timeline).toEqual(linked.timeline);
  expect((await readFile(tail.path)).equals(originalTail)).toBe(true);expect((await readFile(join(tailDirectory,"manifest.json"))).equals(originalManifest)).toBe(true);
  expect((await pcm("reopen")).equals(originalPcm)).toBe(true);
  console.log(JSON.stringify({beforeMedia:{planFrames:720,actualFrames:0,confirmedWorlds:1,bindings:0},actualFrames:720,sceneClock:[0,8,20,24],firstMoveKeyframes:approved.objects.find(o=>o.entityId==="a")!.keyframes.length,turnKeyframes:approved.objects.find(o=>o.entityId==="b")!.keyframes.length,originalPcmBytes:originalPcm.length,guideFrames:4,continuity:{actualV1Frame:239,stageReferenceChangeOnlyStalesGuide:true,reopenedOriginalReceipt:true},providerGenerated:false}));
 }finally{await React.act(async()=>root.unmount());container.remove();vi.unstubAllGlobals();await send({kind:"close"});await rm(path,{recursive:true,force:true});}
},90000);
