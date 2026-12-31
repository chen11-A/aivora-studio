// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {mkdtempSync,rmSync,readFileSync,existsSync,writeFileSync,readdirSync,mkdirSync,unlinkSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID,createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {createProject,type ProjectCommand} from "../core";
import {importMedia,renderPcm} from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {ShotGroupPanel} from "./ShotGroupPanel";
import {GroupSemanticPreviewSession} from "../app/group-semantic-preview";
import type {GroupSemanticRequest} from "../app/group-semantic-contract";
import type {SemanticAdapter} from "../app/group-semantic-adapter";
import type {Snapshot,WorkerEvent,WorkerEnvelope,WorkerRequest,WorkerResponse,RevisionEdit} from "../app/contracts";

const mockAdapter=vi.hoisted(()=>vi.fn<SemanticAdapter>());
vi.mock("../app/group-semantic-adapter",async original=>({...await original<typeof import("../app/group-semantic-adapter")>(),runLocalSemantic:mockAdapter}));
const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
const hash=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
const ff=(args:string[])=>{
 const r=spawnSync(tools.ffmpegPath,["-nostdin","-v","error","-threads","1","-filter_threads","1",...args],{maxBuffer:8*1024*1024,windowsHide:true,timeout:60000});
 if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;
};
async function openTransport(){
 let listener!:(event:{data:WorkerEnvelope})=>void;
 const pending=new Map<string,(r:WorkerEvent)=>void>();
 const saved=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof listener)=>{listener=fn;},postMessage:(r:WorkerEvent)=>{if(!("ready" in r)){pending.get(r.id)?.(r);pending.delete(r.id);}}}});
 try{await import("../app/worker");}finally{if(saved)Object.defineProperty(process,"parentPort",saved);else Reflect.deleteProperty(process,"parentPort");}
 return(request:WorkerRequest)=>new Promise<WorkerResponse>((ok,no)=>{const id=randomUUID();pending.set(id,r=>{if("ready" in r)return;if(!r.ok)no(Error(r.error));else ok(r.response);});listener({data:{id,request}});});
}
it("actual ordered film frames, current targets, read-only semantic review through UI and Worker with explicitly injected model reply",async()=>{
 const scratch=mkdtempSync(join(tmpdir(),"aivora-group-semantic-test-")),project=join(scratch,"project"),cache=join(scratch,"cache");mkdirSync(cache);
 const timeline:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[]};
 const text="物体向右。\n阿宁：你好。\n物体停下。";
 const repo=createProject(project,{title:"动作序列协议诊断",scriptText:text,episodes:[{id:"e",title:"第一集"},{id:"e2",title:"第二集"}],timeline},compileTimeline);
 const edit=(command:ProjectCommand<TimelineDocument>)=>repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
 const host=document.createElement("div");document.body.appendChild(host);const root=createRoot(host);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);mockAdapter.mockReset();
 let request:Awaited<ReturnType<typeof openTransport>>|undefined;
 try{
  const video=join(scratch,"motion.mp4"),sound=join(scratch,"marker.wav");
  ff(["-f","lavfi","-i","testsrc2=s=320x180:r=24:d=2","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",video]);
  ff(["-f","lavfi","-i","aevalsrc=if(lt(n\\,24000)\\,0.125\\,-0.125):s=48000:d=1","-c:a","pcm_s16le",sound]);
  const asset=await importMedia(video,project,tools),audio=await importMedia(sound,project,tools);edit({type:"addAsset",asset});edit({type:"addAsset",asset:audio});
  const rev=repo.snapshot().film.scriptRevision,one=text.indexOf("\n"),two=text.indexOf("\n",one+1);
  edit({type:"setFilmOutline",outline:{id:"o",scriptRevision:rev,scenes:[{id:"s",title:"室内",episodeId:"e"}],entities:[{id:"speaker",kind:"character",name:"阿宁"}],beats:[
   {id:"start",kind:"action",sceneId:"s",sourceStart:0,sourceEnd:one,text:text.slice(0,one)},
   {id:"dialogue",kind:"dialogue",speakerId:"speaker",sceneId:"s",sourceStart:one+1,sourceEnd:two,text:text.slice(one+1,two)},
   {id:"stop",kind:"action",sceneId:"s",sourceStart:two+1,sourceEnd:text.length,text:text.slice(two+1)}]}});
  edit({type:"addDirectorProposal",proposal:{id:"p",scriptRevision:rev,outlineId:"o",shots:[
   {id:"shot-a",sceneId:"s",title:"第一镜",beatIds:["start","dialogue"],referenceEntityIds:["speaker"],lines:[{beatId:"dialogue",speakerId:"speaker",text:text.slice(one+1,two)}],durationTick:240000},
   {id:"shot-b",sceneId:"s",title:"第二镜",beatIds:["stop"],referenceEntityIds:[],lines:[],durationTick:240000}]}});
  edit({type:"adoptDirectorProposal",proposalId:"p"});
  const take={id:"prior",shotId:"shot-a",assetId:asset.id,scriptRevision:rev,outlineId:"o",proposalId:"p",referenceCandidateIds:[],sourceInTick:0,sourceOutTick:240000};
  edit({type:"addShotTake",take});edit({type:"adoptShotTake",takeId:take.id,timeline:{...timeline,tracks:[
   {id:"picture",kind:"video",clips:[{id:"clip",shotId:take.shotId,takeId:take.id,assetId:asset.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:0}]},
   {id:"ambience",kind:"audio",clips:[{id:"audio",assetId:audio.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:0,audioRole:"ambience"}]}]}});
  edit({type:"setShotLock",shotId:take.shotId,locked:true});
  const original=repo.snapshot(),cas=join(project,asset.relativePath),source=readFileSync(cas);
  const resolveMedia=(id:string)=>join(project,original.assets.find(a=>a.id===id)!.relativePath);
  const pcm=async(path:string)=>{await renderPcm(compileTimeline(original.timeline),resolveMedia,path,tools);return hash(ff(["-i",path,"-map","0:a:0","-f","f32le","-c:a","pcm_f32le","-"]));};
  const originalPcm=await pcm(join(scratch,"before.wav"));repo.close();
  request=await openTransport();const opened=await request({kind:"open",directory:project});
  if(opened.kind!=="project")throw Error("project");expect(opened.snapshot).toEqual(original);
  let received:Extract<WorkerResponse,{kind:"groupSemantic"}>|undefined,uiFlight:Promise<unknown>|undefined;
  const urls=new Map<string,string>(),seen:WorkerRequest[]=[];
  const main=new GroupSemanticPreviewSession({chooseModel:async()=>"/native-selected-model-test-only",send:async q=>{seen.push(q);const r=await request!(q);if(r.kind==="groupSemantic")received=r;return r;},cancel:q=>request!(q),publish:path=>{const url="aivora-preview://local/"+randomUUID();urls.set(url,path);return url;},revoke:url=>{const p=urls.get(url);if(p)unlinkSync(p);urls.delete(url);}});
  Object.defineProperty(window,"aivoraV4",{configurable:true,value:{request:(q:GroupSemanticRequest|Extract<WorkerRequest,{kind:"releaseGroupSemantic"}>)=>q.kind==="groupSemantic"?uiFlight=main.prepare(q,cache):(main.release(q),Promise.resolve({kind:"cancelled"}))}});
  mockAdapter.mockImplementation(async(input)=>{
   expect(input.modelDirectory).toBe("/native-selected-model-test-only");
   expect(input.prompt).toContain("物体向右。");expect(input.prompt).toContain("物体停下。");expect(input.prompt).not.toContain("阿宁：你好。");
   expect(input.sampleCount).toBe(14);expect(hash(readFileSync(input.clip))).toBe(input.inputSha256);
   const fields=(path:string,filter?:string)=>ff(["-i",path,...(filter?["-vf",filter,"-fps_mode","passthrough"]:[]),"-map","0:v:0","-an","-pix_fmt","rgb24","-f","framehash","-hash","sha256","-"]).toString().split("\n").filter(row=>row&&!row.startsWith("#")).map(row=>row.split(",").at(-1)!.trim());
   const indices=Array.from({length:14},(_,i)=>Math.floor(i*47/13));
   const filter=`select=${indices.map(n=>`eq(n\\,${n})`).join("+")},scale=336:190:force_original_aspect_ratio=decrease,pad=336:190:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24`;
   expect(fields(input.clip)).toEqual(fields(video,filter));
   return {raw:JSON.stringify({matches:[{id:"B1",status:"match",firstSample:0,lastSample:3,evidence:"注入的协议测试候选，不代表剧情准确"},{id:"B3",status:"uncertain",firstSample:-1,lastSample:-1,evidence:"未证实"}]}),model:{id:"test-only",revision:"fixture",runtime:"injected",modelSha256:"a".repeat(64),projectorSha256:"b".repeat(64),inputSha256:input.inputSha256,elapsedMs:1}};
  });
  const edits=vi.fn<(c:RevisionEdit,d:string)=>void>();
  const show=(s:Snapshot)=>React.act(async()=>root.render(React.createElement(ShotGroupPanel,{snapshot:s,busy:false,edit:edits})));
  const press=async(name:string)=>React.act(async()=>{const b=Array.from(host.querySelectorAll("button")).find(x=>x.textContent===name)!;expect(b.disabled).toBe(false);b.click();});
  await show(original);
  await React.act(async()=>{const el=host.querySelector<HTMLSelectElement>('select[aria-label="镜头组原片"]')!;el.value=asset.id;el.dispatchEvent(new Event("change",{bubbles:true}));});
  const semanticButton=()=>Array.from(host.querySelectorAll("button")).find(x=>x.textContent==="选择离线模型并分析剧情候选")!;
  expect(semanticButton().disabled).toBe(true);
  await React.act(async()=>{host.querySelector<HTMLInputElement>('input[aria-label="登记组镜头 1"]')!.click();});
  await React.act(async()=>{host.querySelector<HTMLInputElement>('input[aria-label="登记组镜头 2"]')!.click();});
  expect(semanticButton().disabled).toBe(false);
  await press("选择离线模型并分析剧情候选");await React.act(async()=>{await uiFlight;});
  if(!received)throw Error("missing review");
  expect(received.review.targets.map(t=>[t.shotId,t.beatId])).toEqual([["shot-a","start"],["shot-a","dialogue"],["shot-b","stop"]]);
  expect(received.review.samples).toHaveLength(14);expect(received.review.samples.some(s=>s.projectFrame===null)).toBe(true);
  expect(received.review.findings.map(f=>f.status)).toEqual(["match","not-audio-verified","uncertain"]);
  expect(host.textContent).toContain("未核对白");expect(host.textContent).toContain("不是剪辑起终帧");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="镜头组 1 源起帧"]')!.value).toBe("");
  expect(edits).not.toHaveBeenCalled();expect(mockAdapter).toHaveBeenCalledTimes(1);expect(urls.size).toBe(1);
  expect(seen[0]).toMatchObject({kind:"groupSemantic",shotIds:["shot-a","shot-b"],modelDirectory:"/native-selected-model-test-only"});
  const originalOut=await request({kind:"snapshot"});expect(originalOut).toEqual(opened);
  await press("清除剧情候选");expect(urls.size).toBe(0);expect(readdirSync(cache)).toEqual([]);
  const q=(id:string):Extract<WorkerRequest,{kind:"groupSemantic"}>=>({kind:"groupSemantic",projectId:original.project.id,revision:original.revision,episodeId:"e",assetId:asset.id,shotIds:["shot-a","shot-b"],requestId:id,modelDirectory:"test-only",outputPath:join(cache,id+".png")});
  const wrong={...q("wrong"),shotIds:["shot-b","shot-a"]};await expect(request(wrong)).rejects.toThrow();expect(existsSync(wrong.outputPath)).toBe(false);
  const changed=Buffer.from(source);changed[changed.length-16]=changed[changed.length-16]!^1;writeFileSync(cas,changed);
  await expect(request(q("tampered"))).rejects.toThrow("原片实际内容");writeFileSync(cas,source);
  expect(mockAdapter).toHaveBeenCalledTimes(1);
  let inflight!:()=>void;const ready=new Promise<void>(resolve=>inflight=resolve);
  mockAdapter.mockImplementationOnce(async(_input,signal)=>new Promise((_ok,no)=>{inflight();signal.addEventListener("abort",()=>no(Error("cancelled fixture")),{once:true});}));
  const flight=request(q("cancelled"));void flight.catch(()=>{});await ready;
  expect(await request({kind:"releaseGroupSemantic",projectId:original.project.id,revision:original.revision,requestId:"cancelled"})).toEqual({kind:"cancelled"});
  await expect(flight).rejects.toThrow();expect(readdirSync(cache)).toEqual([]);
  await expect(request({...q("bad-revision"),revision:original.revision-1})).rejects.toThrow();
  expect(await request({kind:"snapshot"})).toEqual(opened);
  let startStale!:()=>void;const staleReady=new Promise<void>(resolve=>startStale=resolve);
  mockAdapter.mockImplementationOnce(async(_input,signal)=>new Promise((_ok,no)=>{startStale();signal.addEventListener("abort",()=>no(Error("stale fixture")),{once:true});}));
  const stale=request(q("stale"));void stale.catch(()=>{});await staleReady;
  const renamed=await request({kind:"edit",projectId:original.project.id,revision:original.revision,operationId:randomUUID(),edit:{type:"renameProject",title:"测试新修订"}});
  if(renamed.kind!=="project")throw Error("rename");
  await expect(stale).rejects.toThrow();expect(readdirSync(cache)).toEqual([]);
  expect(renamed.snapshot.production).toEqual(original.production);expect(renamed.snapshot.timeline).toEqual(original.timeline);
  expect(await pcm(join(scratch,"after.wav"))).toBe(originalPcm);
  expect(hash(readFileSync(cas))).toBe(asset.sha256);
  console.log(JSON.stringify({fakeModelOnly:true,actualWorkerAndSqlite:true,orderedLosslessFrames:14,dialogueNotVerified:true,lockedPCMSourceUnchanged:true,manualOnly:true,realProviderCalls:0}));
 }finally{await React.act(async()=>root.unmount());await request?.({kind:"close"}).catch(()=>{});try{repo.close();}catch{/* closed */}host.remove();vi.unstubAllGlobals();rmSync(scratch,{recursive:true,force:true});}
},120_000);
