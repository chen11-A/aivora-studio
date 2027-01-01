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
import {App} from "./App";
import {GroupSemanticPreviewSession} from "../app/group-semantic-preview";
import type {SemanticAdapter} from "../app/group-semantic-adapter";
import type {DesktopRequest,DesktopResponse,WorkerEvent,WorkerEnvelope,WorkerRequest,WorkerResponse} from "../app/contracts";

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
it("actual App stage navigation preserves scoped read-only evidence and draft, never preserves registration consent or revives a stale result",async()=>{
 const scratch=mkdtempSync(join(tmpdir(),"aivora-group-semantic-test-")),project=join(scratch,"project"),cache=join(scratch,"cache");mkdirSync(cache);
 const timeline:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[]};
 const text="物体向右。\n阿宁：你好。\n物体停下。";
 const repo=createProject(project,{title:"动作序列协议诊断",scriptText:text,episodes:[{id:"e",title:"第一集"},{id:"e2",title:"第二集"}],timeline},compileTimeline);
 const edit=(command:ProjectCommand<TimelineDocument>)=>repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
 const host=document.createElement("div");document.body.appendChild(host);const root=createRoot(host);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);mockAdapter.mockReset();
 let request:Awaited<ReturnType<typeof openTransport>>|undefined;
 try{
  const video=join(scratch,"motion.mp4"),alternate=join(scratch,"alternate.mp4"),sound=join(scratch,"marker.wav");
  ff(["-f","lavfi","-i","testsrc2=s=320x180:r=24:d=2","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",video]);
  ff(["-f","lavfi","-i","testsrc2=s=320x180:r=24:d=2","-vf","hue=h=45","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",alternate]);
  ff(["-f","lavfi","-i","aevalsrc=if(lt(n\\,24000)\\,0.125\\,-0.125):s=48000:d=1","-c:a","pcm_s16le",sound]);
  const asset=await importMedia(video,project,tools),other=await importMedia(alternate,project,tools),audio=await importMedia(sound,project,tools);edit({type:"addAsset",asset});edit({type:"addAsset",asset:other});edit({type:"addAsset",asset:audio});
  const rev=repo.snapshot().film.scriptRevision,one=text.indexOf("\n"),two=text.indexOf("\n",one+1);
  const spoken=text.slice(text.indexOf("：",one)+1,two);
  expect(spoken).toBe("你好。");
  edit({type:"setFilmOutline",outline:{id:"o",scriptRevision:rev,scenes:[{id:"s",title:"室内",episodeId:"e"}],entities:[{id:"speaker",kind:"character",name:"阿宁"}],beats:[
   {id:"start",kind:"action",sceneId:"s",sourceStart:0,sourceEnd:one,text:text.slice(0,one)},
   {id:"dialogue",kind:"dialogue",speakerId:"speaker",sceneId:"s",sourceStart:one+1,sourceEnd:two,text:spoken},
   {id:"stop",kind:"action",sceneId:"s",sourceStart:two+1,sourceEnd:text.length,text:text.slice(two+1)}]}});
  edit({type:"addDirectorProposal",proposal:{id:"p",scriptRevision:rev,outlineId:"o",shots:[
   {id:"shot-a",sceneId:"s",title:"第一镜",beatIds:["start","dialogue"],referenceEntityIds:["speaker"],lines:[{beatId:"dialogue",speakerId:"speaker",text:spoken}],durationTick:960000},
   {id:"shot-b",sceneId:"s",title:"第二镜",beatIds:["stop"],referenceEntityIds:[],lines:[],durationTick:720000}]}});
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
  let received:Extract<WorkerResponse,{kind:"groupSemantic"}>|undefined,uiFlight:Promise<DesktopResponse>|undefined,actionFlight:Promise<DesktopResponse>|undefined;
  const urls=new Map<string,string>(),seen:WorkerRequest[]=[],edits:DesktopRequest[]=[],releases:string[]=[];
  const chooseModel=vi.fn(async()=>"/native-selected-model-test-only");
  const main=new GroupSemanticPreviewSession({chooseModel,send:async q=>{seen.push(q);const r=await request!(q);if(r.kind==="groupSemantic")received=r;return r;},cancel:q=>request!(q),publish:path=>{const url="aivora-preview://local/"+randomUUID();urls.set(url,path);return url;},revoke:url=>{const p=urls.get(url);if(p)unlinkSync(p);urls.delete(url);}});
  // Actual App entry point; the native model-directory picker is injected,
  // while the production main preview lease, Worker, SQLite and decoding are real.
  const actual=async(q:DesktopRequest):Promise<DesktopResponse>=>{
   if(q.kind==="groupSemantic")return uiFlight=main.prepare(q,cache);
   if(q.kind==="releaseGroupSemantic"){releases.push(q.requestId);main.release(q);return {kind:"cancelled"};}
   if(q.kind==="open"||q.kind==="reopen"||q.kind==="close")main.release();
   if(q.kind==="edit")edits.push(q);
   if(q.kind==="open"||q.kind==="reopen"||q.kind==="close"||q.kind==="snapshot"||q.kind==="edit"){
    const r=await request!(q.kind==="open"||q.kind==="reopen"?{kind:"open",directory:project}:q);
    if(r.kind!=="project"&&r.kind!=="closed")throw Error("project reply");
    if(q.kind==="edit")main.release();
    return r;
   }
   throw Error("unexpected desktop request:"+q.kind);
  };
  Object.defineProperty(window,"aivoraV4",{configurable:true,value:{request:(q:DesktopRequest)=>{
   const p=actual(q);if(q.kind!=="groupSemantic"&&q.kind!=="releaseGroupSemantic")actionFlight=p;return p;
  }}});
  const fixtureReply:SemanticAdapter=async(input)=>({raw:JSON.stringify({matches:[{id:"B1",status:"match",firstSample:0,lastSample:3,evidence:"注入的协议测试候选，不代表剧情准确"},{id:"B3",status:"uncertain",firstSample:-1,lastSample:-1,evidence:"未证实"}]}),model:{id:"test-only",revision:"fixture",runtime:"injected",modelSha256:"a".repeat(64),projectorSha256:"b".repeat(64),inputSha256:input.inputSha256,elapsedMs:1}});
  mockAdapter.mockImplementation(async(input,signal)=>{
   expect(input.modelDirectory).toBe("/native-selected-model-test-only");
   expect(input.prompt).toContain("物体向右。");expect(input.prompt).toContain("物体停下。");expect(input.prompt).not.toContain("阿宁：你好。");
   expect(input.prompt).not.toContain(spoken);
   expect(input.sampleCount).toBe(14);expect(hash(readFileSync(input.clip))).toBe(input.inputSha256);
   const fields=(path:string,filter?:string)=>ff(["-i",path,...(filter?["-vf",filter,"-fps_mode","passthrough"]:[]),"-map","0:v:0","-an","-pix_fmt","rgb24","-f","framehash","-hash","sha256","-"]).toString().split("\n").filter(row=>row&&!row.startsWith("#")).map(row=>row.split(",").at(-1)!.trim());
   const indices=Array.from({length:14},(_,i)=>Math.floor(i*47/13));
   const filter=`select=${indices.map(n=>`eq(n\\,${n})`).join("+")},scale=336:190:force_original_aspect_ratio=decrease,pad=336:190:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24`;
   expect(fields(input.clip)).toEqual(fields(video,filter));
   return fixtureReply(input,signal);
  });
  const button=(name:string)=>Array.from(host.querySelectorAll("button")).find(x=>x.textContent===name)!;
  const press=async(name:string,wait=false)=>React.act(async()=>{const b=button(name);expect(b?.disabled).toBe(false);actionFlight=undefined;b.click();if(wait)await actionFlight;});
  const nav=async(index:number)=>React.act(async()=>{host.querySelectorAll<HTMLButtonElement>('nav[aria-label="制作阶段"] button')[index]!.click();});
  const checkbox=(name:string)=>host.querySelector<HTMLInputElement>('input[aria-label="'+name+'"]')!;
  const toggle=async(name:string)=>React.act(async()=>{checkbox(name).click();});
  const select=async(id:string)=>React.act(async()=>{const el=host.querySelector<HTMLSelectElement>('select[aria-label="镜头组原片"]')!;el.value=id;el.dispatchEvent(new Event("change",{bubbles:true}));});
  const pick=async()=>{await select(asset.id);await toggle("登记组镜头 1");await toggle("登记组镜头 2");};
  const input=(name:string)=>host.querySelector<HTMLInputElement>('input[aria-label="'+name+'"]')!;
  const fill=async(name:string,value:string)=>React.act(async()=>{
   const el=input(name);Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(el,value);el.dispatchEvent(new Event("input",{bubbles:true}));
  });
  const evidenceImage=()=>host.querySelector<HTMLImageElement>('img[alt="剧情候选实际原片采样画面"]');
  const group=()=>host.querySelector('select[aria-label="镜头组原片"]')!.closest("details")!;
  const selectedAsset=()=>host.querySelector<HTMLSelectElement>('select[aria-label="镜头组原片"]')!.value;
  const registration=()=>button("登记 2 个候选片段");
  const delayed=(ignoreAbort=false)=>{
   let entered!:()=>void,aborted!:()=>void,finish!:()=>void,fail!:(e:Error)=>void;
   const ready=new Promise<void>(r=>entered=r),cancelled=new Promise<void>(r=>aborted=r);
   const gate=new Promise<void>((ok,no)=>{finish=ok;fail=no;});
   mockAdapter.mockImplementationOnce(async(value,signal)=>{
    expect(hash(readFileSync(value.clip))).toBe(value.inputSha256);
    entered();signal.addEventListener("abort",()=>{aborted();if(!ignoreAbort)fail(Error("cancelled fixture"));},{once:true});
    await gate;return fixtureReply(value,signal);
   });
   return {ready,cancelled,finish};
  };
  await React.act(async()=>root.render(React.createElement(React.StrictMode,null,React.createElement(App))));
  await press("重新打开",true);await nav(2);await select(asset.id);
  await React.act(async()=>{group().open=true;});
  expect(button("选择离线模型并分析剧情候选").disabled).toBe(true);
  await toggle("登记组镜头 1");await toggle("登记组镜头 2");
  expect(button("选择离线模型并分析剧情候选").disabled).toBe(false);
  expect(checkbox("要求本地 Vulkan GPU").checked).toBe(false);await toggle("要求本地 Vulkan GPU");
  await press("选择离线模型并分析剧情候选");await React.act(async()=>{await uiFlight;});
  if(!received)throw Error("missing review");
  expect(received.review.targets.map(t=>[t.shotId,t.beatId])).toEqual([["shot-a","start"],["shot-a","dialogue"],["shot-b","stop"]]);
  expect(received.review.samples).toHaveLength(14);expect(received.review.samples.some(s=>s.projectFrame===null)).toBe(true);
  expect(received.review.findings.map(f=>f.status)).toEqual(["match","not-audio-verified","uncertain"]);
  expect(host.textContent).toContain("未核对白");expect(host.textContent).toContain("不是剪辑起终帧");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="镜头组 1 源起帧"]')!.value).toBe("");
  expect(edits).toEqual([]);expect(mockAdapter).toHaveBeenCalledTimes(1);expect(chooseModel).toHaveBeenCalledTimes(1);expect(urls.size).toBe(1);
  expect(mockAdapter.mock.calls[0]![0].requireVulkan).toBe(true);
  expect(seen[0]).toMatchObject({kind:"groupSemantic",requireVulkan:true,shotIds:["shot-a","shot-b"],modelDirectory:"/native-selected-model-test-only"});
  expect(await request({kind:"snapshot"})).toEqual(opened);
  // Completed review: actual PNG URL and draft survive navigation, never approval.
  const node=group(),completeUrl=evidenceImage()!.src,completeFile=urls.get(completeUrl)!;
  const completeSha=hash(readFileSync(completeFile)),releaseBefore=releases.length;
  await fill("镜头组 1 源起帧","0");await fill("镜头组 1 源终帧","30");
  await fill("镜头组 2 源起帧","30");await fill("镜头组 2 源终帧","60");
  await toggle("人工确认镜头组切点");expect(checkbox("人工确认镜头组切点").checked).toBe(true);expect(registration().disabled).toBe(false);
  await nav(3);
  expect(group()).toBe(node);const hidden=node.closest("section.stage-content") as HTMLElement;
  expect(hidden.hidden).toBe(true);expect(hidden.hasAttribute("inert")).toBe(true);expect(hidden.style.display).toBe("none");
  expect(host.querySelector(".shot-groups")).toBeNull();expect(checkbox("人工确认镜头组切点")).toBeNull();
  expect(registration()).toBeUndefined();expect(urls.has(completeUrl)).toBe(true);expect(existsSync(completeFile)).toBe(true);
  await nav(2);
  expect(hidden.hidden).toBe(false);expect(hidden.hasAttribute("inert")).toBe(false);expect(group().open).toBe(true);
  expect(selectedAsset()).toBe(asset.id);expect(checkbox("登记组镜头 1").checked).toBe(true);expect(checkbox("登记组镜头 2").checked).toBe(true);
  expect([input("镜头组 1 源起帧").value,input("镜头组 1 源终帧").value,input("镜头组 2 源起帧").value,input("镜头组 2 源终帧").value]).toEqual(["0","30","30","60"]);
  expect(checkbox("人工确认镜头组切点").checked).toBe(false);expect(registration().disabled).toBe(true);
  expect(evidenceImage()!.src).toBe(completeUrl);expect(hash(readFileSync(completeFile))).toBe(completeSha);
  expect(releases).toHaveLength(releaseBefore);expect(seen).toHaveLength(1);expect(mockAdapter).toHaveBeenCalledTimes(1);
  // Changing the actual analysis scope revokes the result, even when changed back.
  await fill("剧情分析源起帧","1");expect(evidenceImage()).toBeNull();expect(urls.size).toBe(0);expect(existsSync(completeFile)).toBe(false);
  await fill("剧情分析源终帧","60");await fill("剧情分析源起帧","");await fill("剧情分析源终帧","");
  expect(evidenceImage()).toBeNull();expect(seen).toHaveLength(1);
  // Pending review: view-only navigation must neither cancel nor start a new model.
  const pending=delayed(true);await fill("剧情分析源起帧","0");await fill("剧情分析源终帧","60");
  await press("选择离线模型并分析剧情候选");await pending.ready;const pendingFlight=uiFlight!,pendingRequest=seen[1],pendingRelease=releases.length;
  expect(button("取消剧情分析")).toBeTruthy();await nav(3);await nav(2);
  expect(button("取消剧情分析")).toBeTruthy();expect(input("剧情分析源起帧").value).toBe("0");expect(input("剧情分析源终帧").value).toBe("60");
  expect(releases).toHaveLength(pendingRelease);expect(seen).toHaveLength(2);expect(seen[1]).toBe(pendingRequest);expect(mockAdapter).toHaveBeenCalledTimes(2);
  // Complete while editing; original result is still available on returning to shots.
  await nav(3);await React.act(async()=>{pending.finish();expect((await pendingFlight).kind).toBe("groupSemantic");});
  const pendingUrl=[...urls.keys()][0]!,pendingPath=urls.get(pendingUrl)!;
  expect(existsSync(pendingPath)).toBe(true);await nav(2);expect(evidenceImage()!.src).toBe(pendingUrl);expect(urls.size).toBe(1);
  expect(seen).toHaveLength(2);expect(chooseModel).toHaveBeenCalledTimes(2);expect(checkbox("人工确认镜头组切点").checked).toBe(false);
  // Changing selected target IDs (and reselecting) cannot resurrect that result.
  await toggle("登记组镜头 2");expect(evidenceImage()).toBeNull();expect(existsSync(pendingPath)).toBe(false);
  await toggle("登记组镜头 2");expect(evidenceImage()).toBeNull();expect(seen).toHaveLength(2);
  // Explicit cancel, even if an adapter delivers a response after abort.
  const cancel=delayed(true);await press("选择离线模型并分析剧情候选");await cancel.ready;const cancelledFlight=uiFlight!;
  await press("取消剧情分析");await cancel.cancelled;
  await React.act(async()=>{cancel.finish();expect(await cancelledFlight).toEqual({kind:"cancelled"});});
  expect(evidenceImage()).toBeNull();expect(readdirSync(cache)).toEqual([]);
  // Switch to a different actual asset and then back before the old result arrives.
  const assetLate=delayed(true);await press("选择离线模型并分析剧情候选");await assetLate.ready;const assetFlight=uiFlight!;
  await select(other.id);await assetLate.cancelled;await pick();
  await React.act(async()=>{assetLate.finish();expect(await assetFlight).toEqual({kind:"cancelled"});});
  expect(selectedAsset()).toBe(asset.id);expect(evidenceImage()).toBeNull();expect(readdirSync(cache)).toEqual([]);
  // Reopening the exact same project and revision resets the scope, including its draft.
  const reopening=delayed(true);await fill("镜头组 1 源起帧","1");await press("选择离线模型并分析剧情候选");await reopening.ready;const reopenedFlight=uiFlight!;
  await press("重新打开",true);await reopening.cancelled;
  await React.act(async()=>{reopening.finish();expect(await reopenedFlight).toEqual({kind:"cancelled"});});
  await nav(2);expect(selectedAsset()).toBe("");expect(evidenceImage()).toBeNull();expect(await request({kind:"snapshot"})).toEqual(opened);
  expect(edits).toEqual([]);expect(mockAdapter).toHaveBeenCalledTimes(5);expect(chooseModel).toHaveBeenCalledTimes(5);expect(readdirSync(cache)).toEqual([]);
  const q=(id:string):Extract<WorkerRequest,{kind:"groupSemantic"}>=>({kind:"groupSemantic",projectId:original.project.id,revision:original.revision,episodeId:"e",assetId:asset.id,shotIds:["shot-a","shot-b"],requestId:id,modelDirectory:"test-only",outputPath:join(cache,id+".png")});
  const wrong={...q("wrong"),shotIds:["shot-b","shot-a"]};await expect(request(wrong)).rejects.toThrow();expect(existsSync(wrong.outputPath)).toBe(false);
  const changed=Buffer.from(source);changed[changed.length-16]=changed[changed.length-16]!^1;writeFileSync(cas,changed);
  await expect(request(q("tampered"))).rejects.toThrow("原片实际内容");writeFileSync(cas,source);
  expect(mockAdapter).toHaveBeenCalledTimes(5);
  await expect(request({...q("bad-revision"),revision:original.revision-1})).rejects.toThrow();
  expect(await request({kind:"snapshot"})).toEqual(opened);
  // A real revision edit in another stage invalidates the hidden scoped owner;
  // a deliberately late adapter completion must not republish.
  await pick();const stale=delayed(true);await press("选择离线模型并分析剧情候选");await stale.ready;const staleFlight=uiFlight!;
  await nav(0);await fill("剧名","测试新修订");await press("保存剧名",true);await stale.cancelled;
  await React.act(async()=>{stale.finish();expect(await staleFlight).toEqual({kind:"cancelled"});});
  await nav(2);expect(selectedAsset()).toBe("");expect(evidenceImage()).toBeNull();expect(readdirSync(cache)).toEqual([]);
  const renamed=await request({kind:"snapshot"});if(renamed.kind!=="project")throw Error("rename");
  expect(renamed.snapshot.revision).toBe(original.revision+1);expect(edits).toHaveLength(1);expect(mockAdapter).toHaveBeenCalledTimes(6);
  expect(renamed.snapshot.production).toEqual(original.production);expect(renamed.snapshot.timeline).toEqual(original.timeline);
  expect(await pcm(join(scratch,"after.wav"))).toBe(originalPcm);
  expect(hash(readFileSync(cas))).toBe(asset.sha256);expect(hash(readFileSync(resolveMedia(other.id)))).toBe(other.sha256);
  await press("关闭工程",true);expect(host.querySelector('select[aria-label="镜头组原片"]')).toBeNull();expect(readdirSync(cache)).toEqual([]);
  console.log(JSON.stringify({fakeModelOnly:true,actualAppNavigation:true,strictMode:true,actualWorkerAndSqlite:true,orderedLosslessFrames:14,dialogueNotVerified:true,sameCompletedPngUrl:true,pendingContinuesAndCompletesWhileEditing:true,draftRetained:true,approvalReset:true,noDuplicateCall:true,explicitCancelShotRangeAssetRevisionReopenCloseInvalidate:true,lateReplyDenied:true,lockedPCMSourceUnchanged:true,manualOnly:true,realProviderCalls:0}));
 }finally{await React.act(async()=>root.unmount());await request?.({kind:"close"}).catch(()=>{});try{repo.close();}catch{/* closed */}host.remove();vi.unstubAllGlobals();rmSync(scratch,{recursive:true,force:true});}
},180_000);
