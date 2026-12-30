import {createServer} from "node:http";
import {spawnSync} from "node:child_process";
import {mkdtemp,mkdir,rm,readFile,rename} from "node:fs/promises";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID} from "node:crypto";
import {expect,it} from "vitest";
import {build} from "vite";
import {createProject,openProject,type ProjectCommand} from "../core";
import {ComfyLedger} from "../comfy";
import {importMedia,renderPcm} from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {prepareShotComfy,dispatchShotComfy,recoverShotComfy} from "../production/comfy-shot-job";
import {StdioFixtureClient as Client} from "./fixtures/stdio-client";
import {approveLocalCancel,openScopedJobLedger} from "./local-cancel";
import type {WorkerEnvelope,WorkerEvent,WorkerRequest,WorkerResponse} from "../app/contracts";
// Real desktop utility Worker boundary over the very same SQLite project
// that the individual stdio host processes are reading.
async function openDesktopWorker(){
 let listen!:(event:{data:WorkerEnvelope})=>void;
 const pending=new Map<string,{resolve(response:WorkerResponse):void;reject(error:Error):void}>();
 const saved=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof listen)=>{listen=fn;},postMessage:(response:WorkerEvent)=>{
  if("ready"in response)return;const waiter=pending.get(response.id);pending.delete(response.id);
  if(response.ok)waiter?.resolve(response.response);else waiter?.reject(Error(response.error));
 }}});
 try{await import("../app/worker");}finally{if(saved)Object.defineProperty(process,"parentPort",saved);else Reflect.deleteProperty(process,"parentPort");}
 return(request:WorkerRequest)=>new Promise<WorkerResponse>((resolve,reject)=>{const id=randomUUID();pending.set(id,{resolve,reject});listen({data:{id,request}});});
}
const T=240000,pid="local-recovery-project";
const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
function ff(args:string[]){const p=spawnSync(tools.ffmpegPath,["-v","error","-threads","1","-filter_threads","1",...args],{windowsHide:true});if(p.status!==0)throw Error(p.stderr.toString());}
const graph={
 "1":{class_type:"CheckpointLoaderSimple",inputs:{ckpt_name:"test.safetensors"}},
 "2":{class_type:"EmptyLatentImage",inputs:{width:64,height:64,batch_size:1}},
 "3":{class_type:"VAEDecode",inputs:{samples:["2",0],vae:["1",2]}},
 "4":{class_type:"CreateVideo",inputs:{images:["3",0],fps:24}},
 "5":{class_type:"SaveVideo",inputs:{video:["4",0],filename_prefix:"fixture",format:"mp4",codec:"h264"}},
};
const meta=(python_module:string,required:Record<string,unknown>,output:string[],output_node=false)=>({python_module,input:{required},output,output_node});
const video="comfy_extras.nodes_video",metadata={
 CheckpointLoaderSimple:meta("nodes",{ckpt_name:[["test.safetensors"]]},["MODEL","CLIP","VAE"]),
 EmptyLatentImage:meta("nodes",{width:["INT"],height:["INT"],batch_size:["INT"]},["LATENT"]),
 VAEDecode:meta("nodes",{samples:["LATENT"],vae:["VAE"]},["IMAGE"]),
 CreateVideo:meta(video,{images:["IMAGE"],fps:["FLOAT"]},["VIDEO"]),
 SaveVideo:meta(video,{video:["VIDEO"],filename_prefix:["STRING"],format:[["mp4"]],codec:[["h264"]]},["VIDEO"],true),
};
it("actual stdio recovery on a synthetic local accepted task, separate exact authority, cancellation history and late result; no repeated POST",async()=>{
 const root=await mkdtemp(join(tmpdir(),"aivora-mcp-recovery-")),path=join(root,"project"),profile=join(root,"profile");
 await mkdir(profile);
 const entry=join(root,"bundle","entry.cjs");
 await build({configFile:false,logLevel:"silent",ssr:{noExternal:["zod"]},build:{ssr:resolve("src/v4/mcp/cli.ts"),target:"node22",outDir:join(root,"bundle"),rollupOptions:{external:["node:sqlite"],output:{format:"cjs",entryFileNames:"entry.cjs"}}}});
 const ledgerPath=join(profile,"comfy-jobs.v1.sqlite"),ledger=new ComfyLedger(ledgerPath);
 const blank:TimelineDocument={version:1,width:64,height:64,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[]};
 const repo=createProject(path,{title:"MCP recovery",projectId:pid,scriptText:"走。停。",timeline:blank,episodes:[{id:"e",title:"集"}]});
 const originalVideo=join(root,"original.mp4"),audio=join(root,"original.wav"),returned=join(root,"returned.mp4");
 ff(["-f","lavfi","-i","color=red:s=64x64:r=30:d=2","-an","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",originalVideo]);
 ff(["-f","lavfi","-i","sine=frequency=630:sample_rate=48000:duration=2","-c:a","pcm_f32le",audio]);
 ff(["-f","lavfi","-i","color=blue:s=64x64:r=24:d=1","-an","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",returned]);
 const bytes=await readFile(returned),posts:string[]=[],gets:string[]=[],accepted=new Map<string,Record<string,{inputs:Record<string,unknown>}>>(),stopped=new Set<string>(),completed=new Set<string>();
 let delayed="",dropNextResponse=false,entered:()=>void=()=>{},release:()=>void=()=>{};
 let waitForHistory:Promise<void>=Promise.resolve();
 const server=createServer((req,res)=>{void(async()=>{
  const url=req.url??"",json=(x:unknown,status=200)=>{res.writeHead(status,{"Content-Type":"application/json"});res.end(JSON.stringify(x));};
  if(req.method==="GET")gets.push(url);
  if(url==="/system_stats"){json({system:{comfyui_version:"synthetic"},devices:[]});return;}
  if(url==="/object_info"){json(metadata);return;}
  if(req.method==="POST"){
   posts.push(url);
   if(url==="/prompt"){
    const parts:Buffer[]=[];for await(const b of req)parts.push(Buffer.from(b));
    const body=JSON.parse(Buffer.concat(parts).toString("utf8"));accepted.set(body.prompt_id,body.prompt);
    if(dropNextResponse){dropNextResponse=false;req.socket.destroy();return;}
    json({prompt_id:body.prompt_id,node_errors:{}});return;
   }
   const m=/^\/api\/jobs\/([^/]+)\/cancel$/.exec(url);
   if(m&&accepted.has(m[1]!)){stopped.add(m[1]!);json({cancelled:true});return;}
  }
  if(url.startsWith("/history/")){
   const id=url.slice(9),prompt=accepted.get(id);
   if(id===delayed){entered();await waitForHistory;}
   if(completed.has(id)&&prompt){json({[id]:{prompt:[1,id,prompt],status:{status_str:"success",completed:true,messages:[]},
    outputs:{"5":{images:[{filename:prompt["5"]!.inputs.filename_prefix+"_00001_.mp4",subfolder:"",type:"output"}]}}}});return;}
   if(stopped.has(id)&&prompt){json({[id]:{prompt:[1,id,prompt],status:{status_str:"error",completed:false,messages:[["execution_interrupted",{}]]},outputs:{}}});return;}
   json({});return;
  }
  if(url.startsWith("/view?")){res.end(bytes);return;}
  if(url==="/queue"){json({queue_running:[],queue_pending:[]});return;}
  json({},404);
 })().catch(()=>res.destroy());});
 await new Promise<void>((yes,no)=>{server.once("error",no);server.listen(0,"127.0.0.1",yes);});
 const address=server.address();if(!address||typeof address==="string")throw Error("fixture listener");
 const instance={origin:"http://127.0.0.1:"+address.port,instanceId:"synth-recovery",revision:"1"};
 const edit=(command:ProjectCommand<TimelineDocument>)=>repo.execute({expectedRevision:repo.snapshot().revision,operationId:randomUUID(),command});
 const launch=(jobId?:string,cancel=false,recover=false)=>new Client(entry,path,pid,false,undefined,undefined,cancel&&jobId?{profile,jobId}:undefined,recover&&jobId?{profile,jobId}:undefined);
 const clients:Client[]=[];let desktop:Awaited<ReturnType<typeof openDesktopWorker>>|undefined;
 const start=async(jobId?:string,cancel=false,recover=false)=>{const c=launch(jobId,cancel,recover);clients.push(c);await c.initialize();return c;};
 const args=(jobId:string)=>({projectId:pid,expectedRevision:repo.snapshot().revision,jobId});
 const result=async(c:Client,n:string,a:Record<string,unknown>)=>{const r=await c.call(n,a);expect(r.result?.isError).toBe(false);return r.result!.structuredContent!;};
 const denied=async(c:Client,n:string,a:Record<string,unknown>)=>{const r=await c.call(n,a);expect(!!r.error||!!r.result?.isError).toBe(true);};
 const dep=(id:string)=>({ledger,currentInstance:()=>instance,mediaTools:tools,approvedJobId:id,timeoutMs:2000});
 const submit=async()=>{const job=await prepareShotComfy(repo,instance,{shotId:"shot",referenceSlots:[],workflow:graph,outputNodeId:"5"},tools);
  expect((await dispatchShotComfy(repo,job,dep(job.id))).kind).toBe("pending");return {job,local:job.target.targetId,native:ledger.find(job.id)!.native_id!};};
 const pcm=async(name:string)=>{const dest=join(root,name+".wav");await renderPcm(compileTimeline(repo.snapshot().timeline),id=>repo.resolveAssetPath(id),dest,tools);return readFile(dest);};
 try{
  const [picture,sound]=await Promise.all([originalVideo,audio].map(p=>importMedia(p,path,tools)));edit({type:"addAssets",assets:[picture!,sound!]});
  const scriptRevision=repo.snapshot().film.scriptRevision,basis={scriptRevision,outlineId:"o",proposalId:"p",referenceCandidateIds:[]};
  edit({type:"setFilmOutline",outline:{id:"o",scriptRevision,scenes:[{id:"s",episodeId:"e",title:"室内"}],entities:[],beats:[
   {id:"b1",sceneId:"s",kind:"action",text:"走。",sourceStart:0,sourceEnd:2},{id:"b2",sceneId:"s",kind:"action",text:"停。",sourceStart:2,sourceEnd:4}]}});
  edit({type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots:[{id:"shot",sceneId:"s",title:"走",beatIds:["b1"],lines:[],durationTick:T,referenceEntityIds:[]},
   {id:"neighbor",sceneId:"s",title:"停",beatIds:["b2"],lines:[],durationTick:T,referenceEntityIds:[]}]}});
  edit({type:"adoptDirectorProposal",proposalId:"p"});
  const take={...basis,id:"manual",shotId:"shot",assetId:picture!.id,sourceInTick:0,sourceOutTick:2*T},neighbor={...take,id:"locked",shotId:"neighbor"};
  edit({type:"addShotTake",take});edit({type:"addShotTake",take:neighbor});
  const clips=[{id:"clip1",shotId:"shot",takeId:"manual",assetId:picture!.id,sourceInTick:0,sourceOutTick:T,timelineStartTick:0},
   {id:"clip2",shotId:"neighbor",takeId:"locked",assetId:picture!.id,sourceInTick:T,sourceOutTick:2*T,timelineStartTick:T}];
  edit({type:"adoptShotTake",takeId:"manual",timeline:{...blank,tracks:[{id:"v",kind:"video",clips:clips.slice(0,1)}]}});
  const timeline:TimelineDocument={...blank,tracks:[{id:"v",kind:"video",clips},{id:"sound",kind:"audio",clips:[{id:"tone",assetId:sound!.id,sourceInTick:0,sourceOutTick:2*T,timelineStartTick:0,gain:.625}]}]};
  edit({type:"adoptShotTake",takeId:"locked",timeline});edit({type:"setShotLock",shotId:"neighbor",locked:true});
  edit({type:"addScene",scene:{id:"empty-cross-test",episodeId:"e",title:"可撤空场"}});
  const original=repo.snapshot(),originalPcm=await pcm("before");
  expect(original.production.takeSelections.find(t=>t.shotId==="neighbor")).toMatchObject({takeId:"locked",locked:true});
  const cancelledJob=await submit(),currentJob=await submit(),lateJob=await submit();
  const defaultC=await start();expect((await defaultC.request("tools/list")).result?.tools?.map(t=>t.name)).not.toContain("recover_job");
  await denied(defaultC,"prepare_recover_job",args(cancelledJob.local));
  const recovering=await start(currentJob.local,false,true);
  expect(await result(recovering,"job_status",{projectId:pid,jobId:currentJob.local})).toMatchObject({localReceiptState:"accepted",status:"running",canRecover:true});
  // Exact same local job ID and copied receipt in another legitimate project
  // cannot borrow this authoritative ledger's stored project/target.
  const ownerBefore=repo.snapshot();
  expect(ledger.find(currentJob.job.id)).toMatchObject({state:"accepted",native_id:currentJob.native});
  expect(ownerBefore.production.jobs.find(j=>j.id===currentJob.local)?.status).toBe("running");
  const foreignGetCount=gets.length,foreignPostCount=posts.length;
  const foreignPath=join(root,"foreign"),foreign=createProject(foreignPath,{title:"Other",projectId:"foreign",scriptText:"走。停。",timeline:blank,episodes:[{id:"e",title:"集"}]});
  try{
   const foreignRun=(command:ProjectCommand<TimelineDocument>)=>foreign.execute({expectedRevision:foreign.snapshot().revision,operationId:randomUUID(),command});
   const foreignRevision=foreign.snapshot().film.scriptRevision,outline=repo.snapshot().film.outline!,proposal=repo.snapshot().film.proposals[0]!;
   foreignRun({type:"setFilmOutline",outline:{...outline,scriptRevision:foreignRevision}});
   foreignRun({type:"addDirectorProposal",proposal:{...proposal,scriptRevision:foreignRevision}});
   foreignRun({type:"adoptDirectorProposal",proposalId:"p"});
   foreignRun({type:"queueShotJobs",jobs:[{...basis,scriptRevision:foreignRevision,shotId:"shot",id:currentJob.local}]});
   foreignRun({type:"markShotJobRunning",jobId:currentJob.local,providerReceiptId:currentJob.job.id});
   const otherHost=new Client(entry,foreignPath,"foreign",false,undefined,undefined,undefined,{profile,jobId:currentJob.local});clients.push(otherHost);await otherHost.initialize();
   const foreignState=foreign.snapshot();
   expect((await result(otherHost,"job_status",{projectId:"foreign",jobId:currentJob.local})).canRecover).toBe(false);
   await denied(otherHost,"prepare_recover_job",{projectId:"foreign",expectedRevision:foreignState.revision,jobId:currentJob.local});
   expect(foreign.snapshot()).toEqual(foreignState);expect(gets).toHaveLength(foreignGetCount);expect(posts).toHaveLength(foreignPostCount);expect(repo.snapshot()).toEqual(ownerBefore);
  }finally{foreign.close();}
  const wrongScope=spawnSync(process.execPath,[entry,"--project",path,"--project-id",pid,"--comfy-user-data-directory",profile,
   "--allow-local-comfy-cancel-job",cancelledJob.local,"--allow-local-comfy-recover-job",currentJob.local]);
  expect(wrongScope.status).not.toBe(0);expect(wrongScope.stdout.length).toBe(0);
  const c=await start(cancelledJob.local,true,true);
  const read=await result(c,"job_status",{projectId:pid,jobId:cancelledJob.local});
  expect(read).toMatchObject({localReceiptState:"accepted",canRecover:true,canCancel:true,providerStatus:"unverified",funding:"unverified"});
  expect(JSON.stringify(read)).not.toContain(cancelledJob.native);expect(JSON.stringify(read)).not.toContain(instance.origin);
  const noRequests=gets.length;
  await denied(c,"prepare_recover_job",{...args(currentJob.local)});
  await denied(c,"prepare_recover_job",{...args(cancelledJob.local),projectId:"other"});
  await denied(c,"prepare_recover_job",{...args(cancelledJob.local),nativeId:cancelledJob.native});
  await denied(c,"recover_job",{...args(cancelledJob.local),preparationId:"forged"});
  const stale=await result(c,"prepare_recover_job",args(cancelledJob.local));expect(gets).toHaveLength(noRequests);
  edit({type:"renameProject",title:"another revision"});
  await denied(c,"recover_job",{...args(cancelledJob.local),expectedRevision:Number(stale.expectedRevision),preparationId:stale.preparationId});
  // Integrated F01/F05/F14: each public desktop edit increments the real
  // shared project revision. Reusing either stale revision or its old
  // preparation ID with a new revision must not access the accepted job or write.
  desktop=await openDesktopWorker();expect((await desktop({kind:"open",directory:path})).kind).toBe("project");
  const editHost=new Client(entry,path,pid,true);clients.push(editHost);await editHost.initialize();
  const crossGet=gets.length,crossPost=posts.length,preCross=repo.snapshot();
  const prepareBoth=async()=>{
   const recovery=await result(c,"prepare_recover_job",args(cancelledJob.local));
   const command=await result(editHost,"prepare_edit",{projectId:pid,expectedRevision:repo.snapshot().revision,command:{type:"renameProject",title:"stale token must not write"}});
   return {recovery,command,rev:repo.snapshot().revision};
  };
  const rejectBoth=async(prep:Awaited<ReturnType<typeof prepareBoth>>)=>{
   const before=repo.snapshot();
   for(const expectedRevision of [prep.rev,before.revision]){
    await denied(c,"recover_job",{projectId:pid,jobId:cancelledJob.local,expectedRevision,preparationId:prep.recovery.preparationId});
    await denied(editHost,"apply_edit",{projectId:pid,expectedRevision,preparationId:prep.command.preparationId});
   }
   expect(repo.snapshot()).toEqual(before);expect(gets).toHaveLength(crossGet);expect(posts).toHaveLength(crossPost);
  };
  const desktopEdit=async(command:Extract<WorkerRequest,{kind:"edit"}>["edit"])=>{
   const before=repo.snapshot(),reply=await desktop!({kind:"edit",projectId:pid,revision:before.revision,operationId:randomUUID(),edit:command});
   if(reply.kind!=="project")throw Error("actual desktop edit expected");
   expect(reply.snapshot).toEqual(repo.snapshot());expect(reply.snapshot.revision).toBe(before.revision+1);
   return reply.snapshot;
  };
  const beforeDelete=await prepareBoth();
  const removed=await desktopEdit({type:"removeEmptyScene",sceneId:"empty-cross-test"});
  expect(removed.scenes).toEqual(preCross.scenes.filter(s=>s.id!=="empty-cross-test"));
  expect(removed.timeline).toEqual(preCross.timeline);expect(removed.production).toEqual(preCross.production);
  await rejectBoth(beforeDelete);
  const beforeMove=await prepareBoth();
  const moved=await desktopEdit({type:"reorder",clipIds:["clip2","clip1"]});
  expect(moved.timeline.tracks.find(t=>t.kind==="video")?.clips.map(clip=>clip.id)).toEqual(["clip2","clip1"]);
  expect(moved.production.jobs).toEqual(preCross.production.jobs);expect(moved.production.takeSelections).toEqual(preCross.production.takeSelections);
  expect(moved.timeline.tracks.find(t=>t.kind==="audio")).toEqual(preCross.timeline.tracks.find(t=>t.kind==="audio"));
  await rejectBoth(beforeMove);
  const restored=await desktopEdit({type:"undo"});
  expect(restored.timeline).toEqual(preCross.timeline);expect(restored.production).toEqual(preCross.production);
  expect(restored.production.takeSelections.find(t=>t.shotId==="neighbor")).toMatchObject({takeId:"locked",locked:true});
  expect(restored.project).toEqual(preCross.project);await rejectBoth(beforeMove);
  expect((await pcm("cross-undo")).equals(originalPcm)).toBe(true);
  // New lease on the same accepted receipt, not a fresh generation request.
  expect(await result(c,"job_status",{projectId:pid,jobId:cancelledJob.local})).toMatchObject({localReceiptState:"accepted",canRecover:true});
  expect(gets).toHaveLength(crossGet);expect(posts).toHaveLength(crossPost);
  await desktop({kind:"close"});desktop=undefined;
  console.log(JSON.stringify({crossModule:"F01/F05/F14 actual Worker and stdio",emptySceneRemoved:true,acceptedJobUnchanged:true,realReorderUndo:true,staleRecoveryAndEditRejectedBothRevisions:true,zeroAdditionalGET:0,zeroAdditionalPOST:0,lockedAndPcmPreserved:true}));
  const old=await result(c,"prepare_recover_job",args(cancelledJob.local)),cancelPrep=await result(c,"prepare_cancel_job",args(cancelledJob.local));
  expect((await result(c,"cancel_job",{...args(cancelledJob.local),preparationId:cancelPrep.preparationId})).confirmed).toBe(false);
  await denied(c,"recover_job",{...args(cancelledJob.local),preparationId:old.preparationId});expect(gets).toHaveLength(noRequests);
  const recovery=await result(c,"prepare_recover_job",args(cancelledJob.local));expect(recovery.localReceiptState).toBe("cancel-requested");
  expect(await result(c,"recover_job",{...args(cancelledJob.local),preparationId:recovery.preparationId})).toMatchObject({recovery:"cancelled",projectStatus:"cancelled",canRecover:false});
  expect(gets.slice(noRequests)).toEqual(["/history/"+cancelledJob.native]);
  const noMore=gets.length;
  await denied(c,"recover_job",{...args(cancelledJob.local),preparationId:recovery.preparationId});
  await denied(c,"prepare_recover_job",args(cancelledJob.local));expect(gets).toHaveLength(noMore);
  expect((await recoverShotComfy(repo,cancelledJob.job.id,dep(cancelledJob.job.id))).kind).toBe("closed");expect(gets).toHaveLength(noMore);

  completed.add(currentJob.native);
  expect((await result(recovering,"job_status",{projectId:pid,jobId:currentJob.local})).canCancel).toBe(false);
  const prep=await result(recovering,"prepare_recover_job",args(currentJob.local));
  expect(await result(recovering,"recover_job",{...args(currentJob.local),preparationId:prep.preparationId})).toMatchObject({recovery:"candidate",projectStatus:"succeeded",canRecover:false});
  const saved=repo.snapshot().production.takes.find(t=>t.id===currentJob.local+":returned")!;expect(saved.staleReason).toBeUndefined();
  expect(await readFile(repo.resolveAssetPath(saved.assetId))).toEqual(bytes);
  await denied(recovering,"prepare_recover_job",args(currentJob.local));
  expect(repo.snapshot().timeline).toEqual(timeline);expect(repo.snapshot().production.takeSelections).toEqual(original.production.takeSelections);

  // Two explicitly approved host processes. Recovery reads the actual history,
  // a targeted cancellation arrives before the same native job returns late.
  const lateRecovery=await start(lateJob.local,false,true),lateCancel=await start(lateJob.local,true,false);
  const lp=await result(lateRecovery,"prepare_recover_job",args(lateJob.local)),cp=await result(lateCancel,"prepare_cancel_job",args(lateJob.local));
  delayed=lateJob.native;const arrived=new Promise<void>(yes=>{entered=yes;});waitForHistory=new Promise<void>(yes=>{release=yes;});
  const pending=result(lateRecovery,"recover_job",{...args(lateJob.local),preparationId:lp.preparationId});
  await arrived;await result(lateCancel,"cancel_job",{...args(lateJob.local),preparationId:cp.preparationId});
  completed.add(lateJob.native);release();
  expect(await pending).toMatchObject({recovery:"stale",projectStatus:"succeeded",canRecover:false});
  const historical=repo.snapshot().production.takes.find(t=>t.id===lateJob.local+":returned")!;
  expect(historical.staleReason).toBeTruthy();expect(historical.assetId).toBe(saved.assetId);
  expect(repo.snapshot().production.takes.filter(t=>t.id===currentJob.local+":returned"||t.id===lateJob.local+":returned")).toHaveLength(2);
  expect(posts).toEqual(["/prompt","/prompt","/prompt","/api/jobs/"+cancelledJob.native+"/cancel","/api/jobs/"+lateJob.native+"/cancel"]);
  expect(posts.some(p=>p.includes("/upload"))).toBe(false);
  expect(repo.snapshot().timeline).toEqual(timeline);expect(repo.snapshot().production.takeSelections).toEqual(original.production.takeSelections);
  expect(repo.snapshot().production.takeSelections.find(t=>t.shotId==="neighbor")).toMatchObject({takeId:"locked",locked:true});
  expect((await pcm("after")).equals(originalPcm)).toBe(true);
  expect(await readFile(repo.resolveAssetPath(picture!.id))).toEqual(await readFile(originalVideo));
  expect(await readFile(repo.resolveAssetPath(sound!.id))).toEqual(await readFile(audio));
  const reopened=openProject<TimelineDocument>(path);try{expect(reopened.snapshot()).toEqual(repo.snapshot());}finally{reopened.close();}
  // Fabricated project-local receipt has no accepted authoritative record.
  edit({type:"queueShotJobs",jobs:[{...basis,id:"not-accepted",shotId:"shot"}]});
  edit({type:"markShotJobRunning",jobId:"not-accepted",providerReceiptId:"UNVERIFIED_RECEIPT"});
  const unknown=await start("not-accepted",false,true);
  expect((await result(unknown,"job_status",{projectId:pid,jobId:"not-accepted"})).canRecover).toBe(false);
  await denied(unknown,"prepare_recover_job",args("not-accepted"));
  // A real local fake accepted the initial prompt but the POST acknowledgment
  // was lost. The persisted planned UUID is not an accepted native receipt.
  const uncertain=await prepareShotComfy(repo,instance,{shotId:"shot",referenceSlots:[],workflow:graph,outputNodeId:"5"},tools);
  dropNextResponse=true;expect((await dispatchShotComfy(repo,uncertain,dep(uncertain.id))).kind).toBe("unknown");
  expect(ledger.find(uncertain.id)).toMatchObject({state:"unknown",native_id:null});
  const noPolls=gets.length,noPosts=posts.length,uncertainClient=await start(uncertain.target.targetId,false,true);
  expect(await result(uncertainClient,"job_status",{projectId:pid,jobId:uncertain.target.targetId})).toMatchObject({localReceiptState:"unknown",canRecover:false});
  await denied(uncertainClient,"prepare_recover_job",args(uncertain.target.targetId));expect(gets).toHaveLength(noPolls);expect(posts).toHaveLength(noPosts);
  console.log(JSON.stringify({actualSyntheticLoopback:true,acceptedJobs:3,ambiguousNativeReceiptRejected:true,foreignLedgerAcceptedOwnerRejected:true,neighborLockPreserved:true,newRecoveryPosts:0,cancelledHistory:true,currentCandidate:true,lateCancelledCandidateHistorical:true,originalPcmUnchanged:true,terminalAndUnverifiedRejected:true,realProviderCalls:0}));
 }finally{release();if(desktop)await desktop({kind:"close"}).catch(()=>{});for(const c of clients)await c.close().catch(()=>{});repo.close();ledger.close();server.closeAllConnections();await new Promise<void>(done=>server.close(()=>done()));await rm(root,{recursive:true,force:true});}
},90000);

it("shared launcher ledger inode replacement refuses both local operations before any access",async()=>{
 const root=await mkdtemp(join(tmpdir(),"aivora-recover-inode-"));
 try{
  const ledgerPath=join(root,"comfy-jobs.v1.sqlite"),old=new ComfyLedger(ledgerPath);old.close();
  const scope=approveLocalCancel(root,"job");
  const replacement=join(root,"other.sqlite"),next=new ComfyLedger(replacement);next.close();
  // Keep the previous inode alive while a different file replaces its name.
  await rename(ledgerPath,join(root,"held.sqlite"));await rename(replacement,ledgerPath);
  expect(()=>openScopedJobLedger(scope,true)).toThrow(/账本已替换/);
  expect(()=>openScopedJobLedger(scope,false)).toThrow(/账本已替换/);
 }finally{await rm(root,{recursive:true,force:true});}
});
