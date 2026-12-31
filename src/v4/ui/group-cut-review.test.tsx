// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {mkdtempSync,rmSync,readFileSync,existsSync,writeFileSync,readdirSync,mkdirSync,unlinkSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID,createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {createProject,openProject,type ProjectCommand} from "../core";
import {importMedia,renderPcm,probeMedia} from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {ShotGroupPanel} from "./ShotGroupPanel";
import {GroupCutPreviewSession} from "../app/group-cut-preview";
import type {GroupCutRequest} from "../app/group-cut-contract";
import type {Snapshot,WorkerEvent,WorkerEnvelope,WorkerRequest,WorkerResponse,RevisionEdit} from "../app/contracts";
import {makeCutMotionFixture} from "../../../scripts/v4-cut-motion-fixture.mjs";

const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
const hash=(b:Uint8Array|string)=>createHash("sha256").update(b).digest("hex");
const ff=(args:string[])=>{
 const r=spawnSync(tools.ffmpegPath,["-nostdin","-v","error","-threads","1","-filter_threads","1",...args],{maxBuffer:8*1024*1024,windowsHide:true,timeout:60000});
 if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;
};
async function openTransport(){
 let listener!:(event:{data:WorkerEnvelope})=>void;const pending=new Map<string,(r:WorkerEvent)=>void>();
 const saved=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof listener)=>{listener=fn;},postMessage:(r:WorkerEvent)=>{if(!("ready"in r)){pending.get(r.id)?.(r);pending.delete(r.id);}}}});
 try{await import("../app/worker");}finally{if(saved)Object.defineProperty(process,"parentPort",saved);else Reflect.deleteProperty(process,"parentPort");}
 return(request:WorkerRequest)=>new Promise<WorkerResponse>((ok,no)=>{const id=randomUUID();pending.set(id,r=>{if("ready"in r||r.id!==id)no(Error("unexpected reply"));else if(!r.ok)no(Error(r.error));else ok(r.response);});listener({data:{id,request}});});
}
it("actual motion cuts and false flash, exact native PTS and adjacent pixels through real UI + Worker; only manual edit registers",async()=>{
 const scratch=mkdtempSync(join(tmpdir(),"aivora-group-cut-test-")),project=join(scratch,"project"),cache=join(scratch,"cache");
 mkdirSync(cache);
 const empty:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[]};
 const text="走进房间。\n关上门。";
 const repo=createProject(project,{title:"原创运动切点诊断",scriptText:text,episodes:[{id:"e",title:"第一集"},{id:"e2",title:"第二集"}],timeline:empty},compileTimeline);
 const run=(command:ProjectCommand<TimelineDocument>)=>repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
 const host=document.createElement("div");document.body.appendChild(host);const root=createRoot(host);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 let request:Awaited<ReturnType<typeof openTransport>>|undefined;
 try{
  const off=join(scratch,"original-off-grid.mp4"),on=join(scratch,"original-grid.mp4"),still=join(scratch,"repeat.mp4"),variable=join(scratch,"vfr.mp4"),long=join(scratch,"long.mp4"),rapid=join(scratch,"rapid.mp4");
  makeCutMotionFixture(tools.ffmpegPath,off,{rate:"24000/1001"});
  makeCutMotionFixture(tools.ffmpegPath,on);
  makeCutMotionFixture(tools.ffmpegPath,still,{repeat:true});
  makeCutMotionFixture(tools.ffmpegPath,variable,{rate:"24000/1001",vfr:true});
  makeCutMotionFixture(tools.ffmpegPath,rapid,{rapid:true});
  await expect(probeMedia(variable,tools)).rejects.toThrow("VFR");
  ff(["-f","lavfi","-i","testsrc2=s=64x64:r=1:d=61","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",long]);
  ff(["-f","lavfi","-i","aevalsrc=if(lt(n\\,24000)\\,0.125\\,-0.125):s=48000:d=1","-c:a","pcm_s16le",join(scratch,"marker.wav")]);
  const importFile=async(p:string)=>{const a=await importMedia(p,project,tools);run({type:"addAsset",asset:a});return a;};
  const offAsset=await importFile(off),onAsset=await importFile(on),stillAsset=await importFile(still),longAsset=await importFile(long),rapidAsset=await importFile(rapid),audio=await importFile(join(scratch,"marker.wav"));
  const r=repo.snapshot().film.scriptRevision,split=text.indexOf("\n");
  run({type:"setFilmOutline",outline:{id:"outline",scriptRevision:r,scenes:[{id:"s",title:"室内",episodeId:"e"}],entities:[],beats:[
   {id:"a",kind:"action",sceneId:"s",sourceStart:0,sourceEnd:split,text:text.slice(0,split)},
   {id:"b",kind:"action",sceneId:"s",sourceStart:split+1,sourceEnd:text.length,text:text.slice(split+1)}]}});
  run({type:"addDirectorProposal",proposal:{id:"plan",outlineId:"outline",scriptRevision:r,shots:[
   {id:"shot-a",sceneId:"s",title:"进门",beatIds:["a"],referenceEntityIds:[],lines:[],durationTick:240000},
   {id:"shot-b",sceneId:"s",title:"关门",beatIds:["b"],referenceEntityIds:[],lines:[],durationTick:240000}]}});
  run({type:"adoptDirectorProposal",proposalId:"plan"});
  const take={id:"prior",shotId:"shot-a",assetId:onAsset.id,scriptRevision:r,outlineId:"outline",proposalId:"plan",referenceCandidateIds:[],sourceInTick:0,sourceOutTick:240000};
  run({type:"addShotTake",take});run({type:"adoptShotTake",takeId:take.id,timeline:{...empty,tracks:[
   {id:"v",kind:"video",clips:[{id:"picture",takeId:take.id,shotId:take.shotId,assetId:take.assetId,sourceInTick:0,sourceOutTick:240000,timelineStartTick:0}]},
   {id:"ambience",kind:"audio",clips:[{id:"a",assetId:audio.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:0,audioRole:"ambience"}]}]}});
  run({type:"setShotLock",shotId:take.shotId,locked:true});
  const original=repo.snapshot(),resolveMedia=(id:string)=>join(project,original.assets.find(a=>a.id===id)!.relativePath);
  const originalBytes=original.assets.map(a=>({id:a.id,sha:hash(readFileSync(resolveMedia(a.id)))}));
  await renderPcm(compileTimeline(original.timeline),resolveMedia,join(scratch,"original.wav"),tools);
  const basePcm=ff(["-i",join(scratch,"original.wav"),"-map","0:a:0","-f","f32le","-c:a","pcm_f32le","-"]);
  repo.close();
  request=await openTransport();
  const opened=await request({kind:"open",directory:project});if(opened.kind!=="project")throw Error("project reply");
  expect(opened.snapshot).toEqual(original);
  const sc={projectId:original.project.id,revision:original.revision,episodeId:"e"};
  const urls=new Map<string,string>(),seen:WorkerRequest[]=[];
  let uiFlight:Promise<unknown>|undefined,result:Extract<WorkerResponse,{kind:"groupCuts"}>|undefined;
  const main=new GroupCutPreviewSession({send:async q=>{seen.push(q);const response=await request!(q);if(response.kind==="groupCuts")result=response;return response;},cancel:q=>request!(q),
   publish:path=>{const url="aivora-preview://local/"+randomUUID();urls.set(url,path);return url;},
   revoke:url=>{const path=urls.get(url);if(path)unlinkSync(path);urls.delete(url);}});
  Object.defineProperty(window,"aivoraV4",{configurable:true,value:{request:(q:GroupCutRequest|Extract<WorkerRequest,{kind:"releaseGroupCuts"}>)=>{
   if(q.kind==="groupCuts")return uiFlight=main.prepare(q,cache);
   main.release(q);return Promise.resolve({kind:"cancelled"});
  }}});
  const edits=vi.fn<(c:RevisionEdit,d:string)=>void>();
  const show=(s:Snapshot)=>React.act(async()=>root.render(React.createElement(ShotGroupPanel,{snapshot:s,busy:false,edit:edits})));
  await show(original);
  async function select(id:string){const el=host.querySelector<HTMLSelectElement>('select[aria-label="镜头组原片"]')!;await React.act(async()=>{el.value=id;el.dispatchEvent(new Event("change",{bubbles:true}));});}
  const button=(name:string)=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent===name)!;
  const press=async(name:string,wait=true)=>{uiFlight=undefined;await React.act(async()=>{const b=button(name);expect(b?.disabled).toBe(false);b.click();});if(wait&&uiFlight)await React.act(async()=>{await uiFlight;});};
  await select(offAsset.id);
  await press("分析切点候选");
  if(!result?.review.sheet||!result.path)throw Error("expected actual contact sheet receipt");
  const report=result.review,sheet=report.sheet!;
  expect(report.nativeFrameCount).toBe(288);expect(report.firstPts).toBe("48048");expect(report.nativeTimeBase).toEqual({num:1,den:24000});
  expect(report.candidates.map(c=>c.sourceFrame)).toEqual([120,210,240]);
  expect(report.candidates.map(c=>c.nativePts)).toEqual(["168168","258258","288288"]);
  expect(report.candidates.every(c=>c.projectFrame===null)).toBe(true);
  expect(sheet.tileFrames).toEqual([119,120,209,210,239,240]);
  expect(host.textContent).toContain("与项目时间格无可核实的精确帧对应");
  expect(host.textContent).toContain("不判断剧情、匹配节拍、登记或采用");
  const url=host.querySelector<HTMLImageElement>('img[alt="切点前后真实原片相邻画面对照"]')!.src;
  expect(urls.has(url)).toBe(true);expect(hash(readFileSync(urls.get(url)!))).toBe(sheet.sha256);
  // Compare every actual tile byte against independently decoded original frames.
  const tiles=sheet.tileFrames,cols=sheet.columns;
  const selected=ff(["-i",off,"-vf",`select=${tiles.map(n=>`eq(n\\,${n})`).join("+")},scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:(ow-iw)/2:(oh-ih)/2,setsar=1,format=rgb24`,"-fps_mode","passthrough","-f","rawvideo","-pix_fmt","rgb24","-"]);
  const tiled=ff(["-i",urls.get(url)!,"-f","rawvideo","-pix_fmt","rgb24","-"]);
  for(let i=0;i<tiles.length;i++){
   const tile=Buffer.concat(Array.from({length:90},(_,y)=>{const b=((Math.floor(i/cols)*90+y)*cols*160+i%cols*160)*3;return tiled.subarray(b,b+160*3);}));
   expect(hash(tile)).toBe(hash(selected.subarray(i*90*160*3,(i+1)*90*160*3)));
  }
  expect(edits).not.toHaveBeenCalled();expect((await request({kind:"snapshot"}))).toEqual(opened);
  // The source changes during selection; old URL must be revoked and never retained by the new source.
  await select(onAsset.id);expect(urls.size).toBe(0);expect(host.querySelector("img")).toBeNull();
  await press("分析切点候选");
  expect(result!.review.candidates.map(c=>c.projectFrame)).toEqual([120,210,240]);
  expect(host.textContent).toContain("精确对应项目源帧 120");
  expect(button("登记 0 个候选片段").disabled).toBe(true);
  await press("清除切点证据");expect(urls.size).toBe(0);
  await press("分析切点候选",false);const interrupted=uiFlight;expect(interrupted).toBeTruthy();
  await select(stillAsset.id);if(interrupted)await React.act(async()=>{await interrupted;});
  expect(host.querySelector("img")).toBeNull();expect(urls.size).toBe(0);
  await select(stillAsset.id);await press("分析切点候选");expect(result!.review.candidates).toEqual([]);expect(host.textContent).toContain("未发现候选不代表没有切点");
  expect(host.querySelector("img")).toBeNull();
  await select(rapidAsset.id);await press("分析切点候选");
  const capped=result!.review;expect(capped.totalCandidates).toBeGreaterThan(12);expect(capped.candidates).toHaveLength(12);
  expect(capped.candidates.map(c=>c.sourceFrame)).toEqual(capped.candidates.map(c=>c.sourceFrame).sort((a,b)=>a-b));
  expect(capped.candidates.some((c,i)=>i>0&&c.sourceFrame===capped.candidates[i-1]!.sourceFrame+1)).toBe(true);
  expect(capped.sheet!.tileFrames.length).toBeLessThan(24);
  for(const c of capped.candidates){expect(capped.sheet!.tileFrames[c.beforeTile]).toBe(c.sourceFrame-1);expect(capped.sheet!.tileFrames[c.afterTile]).toBe(c.sourceFrame);}
  expect(host.textContent).toContain("仅显示分数最高的 12 个");
  await select(longAsset.id);expect(button("分析切点候选").disabled).toBe(true);
  const direct=(assetId:string,overrides:Partial<GroupCutRequest>={},outputPath=join(cache,randomUUID()+".png"))=>({kind:"groupCuts" as const,...sc,requestId:randomUUID(),assetId,...overrides,outputPath});
  for(const invalid of [direct(onAsset.id,{projectId:"foreign"}),direct(onAsset.id,{revision:sc.revision-1}),direct(onAsset.id,{episodeId:"e2"}),direct(audio.id),direct(longAsset.id)]){
   await expect(request(invalid)).rejects.toThrow();expect(existsSync(invalid.outputPath)).toBe(false);
  }
  // Verify no overwrite and same-size changed source is rejected before evidence.
  const existing=join(cache,"existing.png");writeFileSync(existing,"keep");
  await expect(request(direct(onAsset.id,{},existing))).rejects.toThrow("输出文件已存在");expect(readFileSync(existing,"utf8")).toBe("keep");unlinkSync(existing);
  const bytes=readFileSync(resolveMedia(onAsset.id));
  try{const altered=Buffer.from(bytes);altered[altered.length-1]=altered[altered.length-1]!^1;writeFileSync(resolveMedia(onAsset.id),altered);
   const tampered=direct(onAsset.id);await expect(request(tampered)).rejects.toThrow("内容已改变");expect(existsSync(tampered.outputPath)).toBe(false);
  }finally{writeFileSync(resolveMedia(onAsset.id),bytes);}
  const cancelled=direct(onAsset.id),flight=request(cancelled).then(()=>false,()=>true);
  await vi.waitFor(()=>expect(readdirSync(cache).some(f=>f.startsWith(".aivora-media-"))).toBe(true),{interval:5,timeout:10000});
  expect((await request({kind:"releaseGroupCuts",...sc,requestId:cancelled.requestId})).kind).toBe("cancelled");
  expect(await flight).toBe(true);expect(readdirSync(cache)).toEqual([]);
  // Real Worker revision change during final evidence staging, not simply a bad revision at request entry.
  const stale=direct(onAsset.id),old=request(stale).then(()=>false,()=>true);
  await vi.waitFor(()=>expect(readdirSync(cache).some(f=>f.startsWith(".aivora-media-"))).toBe(true),{interval:5,timeout:10000});
  const changed=await request({kind:"edit",...sc,operationId:randomUUID(),edit:{type:"renameProject",title:"新修订"}});
  if(changed.kind!=="project")throw Error("expected project");
  expect(await old).toBe(true);expect(readdirSync(cache)).toEqual([]);
  const restored=await request({kind:"edit",projectId:sc.projectId,revision:changed.snapshot.revision,operationId:randomUUID(),edit:{type:"undo"}});
  if(restored.kind!=="project")throw Error("expected undo");
  expect(restored.snapshot.timeline).toEqual(original.timeline);expect(restored.snapshot.production).toEqual(original.production);
  await show(restored.snapshot);await select(onAsset.id);await press("分析切点候选");
  await renderPcm(compileTimeline(restored.snapshot.timeline),resolveMedia,join(scratch,"after.wav"),tools);
  expect(ff(["-i",join(scratch,"after.wav"),"-map","0:a:0","-f","f32le","-c:a","pcm_f32le","-"])).toEqual(basePcm);
  // Use the untouched manual half-open range workflow. Analysis never checks or fills it.
  const check=async(name:string)=>{const el=host.querySelector<HTMLInputElement>('input[aria-label="'+name+'"]')!;await React.act(async()=>el.click());};
  const input=async(name:string,value:string)=>{const el=host.querySelector<HTMLInputElement>('input[aria-label="'+name+'"]')!;await React.act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(el,value);el.dispatchEvent(new Event("input",{bubbles:true}));});};
  await check("登记组镜头 1");await check("登记组镜头 2");
  expect(host.querySelector<HTMLInputElement>('input[aria-label="镜头组 1 源起帧"]')!.value).toBe("");
  expect(button("登记 2 个候选片段").disabled).toBe(true);
  await input("镜头组 1 源起帧","0");await input("镜头组 1 源终帧","120");await input("镜头组 2 源起帧","120");await input("镜头组 2 源终帧","240");
  await check("人工确认镜头组切点");await press("登记 2 个候选片段");expect(edits).toHaveBeenCalledTimes(1);
  const command=edits.mock.calls[0]![0];expect(command).toMatchObject({type:"registerShotGroup",manualReviewed:true,rows:[{shotId:"shot-a",startFrame:0,endFrame:120},{shotId:"shot-b",startFrame:120,endFrame:240}]});
  const registered=await request({kind:"edit",projectId:sc.projectId,revision:restored.snapshot.revision,operationId:randomUUID(),edit:command});
  if(registered.kind!=="project")throw Error("real register reply");
  expect(registered.snapshot.production.takeSelections).toEqual(original.production.takeSelections);expect(registered.snapshot.timeline).toEqual(original.timeline);
  expect(registered.snapshot.production.takes.slice(1).map(t=>[t.sourceInTick,t.sourceOutTick,t.group?.boundarySource])).toEqual([[0,960000,"manual"],[960000,1920000,"manual"]]);
  await React.act(async()=>root.unmount());expect(urls.size).toBe(0);
  expect(originalBytes.map(a=>({id:a.id,sha:hash(readFileSync(resolveMedia(a.id)))}))).toEqual(originalBytes);
  await request({kind:"close"});request=undefined;
  const reopen=openProject(project,compileTimeline);try{expect(reopen.snapshot()).toEqual(registered.snapshot);expect(await reopen.verifyAssets()).toEqual([]);}finally{reopen.close();}
  console.log(JSON.stringify({audit:"actual Worker+SQLite+React private preview; original motion fixture",offGridNativePts:report.candidates.map(c=>c.nativePts),detected:report.candidates.map(c=>c.sourceFrame),knownHardCuts:[120,240],falseFlash:210,actualTileByteEqual:true,zeroCandidatesNotProof:true,manualReviewOnly:true,capAndDedup:{total:capped.totalCandidates,shown:capped.candidates.length,tiles:capped.sheet!.tileFrames.length},realMidStagingCancel:true,realStaleRevision:true,assetsAndPcmUnchanged:true,actualProviderCalls:0}));
 }finally{
  if(request)await request({kind:"close"});try{repo.close();}catch{/* already closed */}
  if(host.firstChild)await React.act(async()=>root.unmount());host.remove();Reflect.deleteProperty(window,"aivoraV4");vi.unstubAllGlobals();rmSync(scratch,{recursive:true,force:true});
 }
},120000);
