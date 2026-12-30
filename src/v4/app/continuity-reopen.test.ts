import {it,expect,vi} from "vitest";
import {mkdtemp,readFile,rm,writeFile,stat,readdir,rename,symlink,unlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID,createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {DatabaseSync} from "node:sqlite";
import {createProject,PROJECT_DB_FILENAME,type ProjectCommand} from "../core";
import {importMedia,renderPcm} from "../media";
import * as mediaApi from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {compileVoiceTracks,assertAppliedSubtitleVoices,type SubtitleDocument} from "../subtitles";
import {validateMcpTimeline} from "../mcp/scope";
import {withRegularContinuityFile} from "./continuity-files";
import {copyContinuityPreview} from "./continuity-preview";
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
it("reopens actual project-registered tail proof without decoding again; rejects unknown, forged and failed registration",async()=>{
 const decodeSpy=vi.spyOn(mediaApi,"previewFrame"),probeSpy=vi.spyOn(mediaApi,"probeMedia");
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
  const actualPcm=async(name:string)=>{const p=join(root,name+".wav");await renderPcm(compileTimeline(s.timeline),media,p,tools);return ff(["-i",p,"-c:a","pcm_f32le","-f","f32le","-"]);};
  const before=await actualPcm("before");expect(before.some(x=>x!==0)).toBe(true);
  const outputPath=join(root,"reference");
  const request={kind:"continuityReference" as const,...scope(),shotId:"shot-b",outputPath};
  const response=await send(request);if(response.kind!=="continuityReference")throw Error("No tail");
  const r=response.receipt;expect(r.basis).toMatchObject({targetShotId:"shot-b",previous:{clipId:"clip-0",takeId:"take-a",shotId:"shot-a",sourceInTick:0,sourceOutTick:T},displayFrame:29,sourceTick:232000});
  expect(r.source.index).toBe(58);
  expect(r.version).toBe(2);if(r.version!==2)throw Error("Expected persisted receipt");
  expect(r.receiptId).toBe(response.referenceId);
  const manifestPath=join(outputPath,"manifest.json"),png=await readFile(response.path),manifest=await readFile(manifestPath);
  const receipts=()=>{const db=new DatabaseSync(join(directory,PROJECT_DB_FILENAME),{readOnly:true});try{return db.prepare("SELECT reference_id,digest FROM continuity_receipts ORDER BY reference_id").all();}finally{db.close();}};
  const originalReceipts=receipts();expect(originalReceipts).toHaveLength(1);expect(originalReceipts[0]).toMatchObject({reference_id:r.receiptId});
  const mtime=await Promise.all([response.path,manifestPath].map(async p=>(await stat(p,{bigint:true})).mtimeNs));
  expect(createHash("sha256").update(png).digest("hex")).toBe(r.png.sha256);
  const decodeCalls=decodeSpy.mock.calls.length,probeCalls=probeSpy.mock.calls.length;expect(decodeCalls).toBe(1);expect(probeCalls).toBeGreaterThan(0);
  await send({kind:"close"});s=project(await send({kind:"open",directory}));
  expect(s).toEqual(original);
  await expect(send({kind:"continuityCheck",...scope(),referenceId:response.referenceId})).rejects.toThrow(/离开当前工程会话/);
  const open=async(status:string,shotId="shot-b",path=manifestPath)=>{
   const opened=await send({kind:"continuityOpen",...scope(),shotId,manifestPath:path});
   expect(opened).toMatchObject({kind:"continuityOpen",status});return opened;
  };
  const opened=await open("current");expect(opened).toMatchObject({receipt:r,referenceId:r.receiptId,path:response.path});
  expect(await send({kind:"continuityCheck",...scope(),referenceId:r.receiptId})).toMatchObject({kind:"continuityCheck",status:"current",png:r.png});
  expect(project(await send({kind:"snapshot"}))).toEqual(original);
  expect(decodeSpy.mock.calls).toHaveLength(decodeCalls);expect(probeSpy.mock.calls).toHaveLength(probeCalls);
  expect((await readFile(response.path)).equals(png)).toBe(true);expect((await readFile(manifestPath)).equals(manifest)).toBe(true);
  expect(await Promise.all([response.path,manifestPath].map(async p=>(await stat(p,{bigint:true})).mtimeNs))).toEqual(mtime);
  expect((await readdir(outputPath)).sort()).toEqual(["manifest.json","tail.png"]);
  expect((await actualPcm("reopened")).equals(before)).toBe(true);assertAppliedSubtitleVoices(s.timeline,doc,s.assets);

  // Trusted actual PNG bytes but wrong target must not become attached to it.
  await open("unverified","shot-c");await open("unverified","shot-b",response.path);
  const {receiptId:_,...legacy}=r;void _;
  await writeFile(manifestPath,JSON.stringify({...legacy,version:1}));expect(await open("unverified")).toMatchObject({message:expect.stringMatching(/旧版|无法恢复/)});
  await writeFile(manifestPath,JSON.stringify({...r,receiptId:randomUUID()}));await open("unverified");
  await writeFile(manifestPath,JSON.stringify({...r}).replace(/"revision":\d+/,'"revision":1e999'));await open("damaged");
  await writeFile(manifestPath,Buffer.alloc(128*1024+1,32));const unread=vi.fn(async()=>undefined);
  await expect(withRegularContinuityFile(manifestPath,128*1024,unread)).rejects.toThrow(/大小/);expect(unread).not.toHaveBeenCalled();await open("damaged");
  // Rewrite both external files and self-assert a new valid SHA. The independent project receipt is unchanged.
  const changed=Buffer.concat([png,Buffer.from([0])]);await writeFile(response.path,changed);
  await writeFile(manifestPath,JSON.stringify({...r,png:{...r.png,byteLength:changed.length,sha256:createHash("sha256").update(changed).digest("hex")}}));
  const forged=await open("damaged");expect(forged).not.toHaveProperty("path");expect((await readFile(response.path)).equals(changed)).toBe(true);
  await writeFile(manifestPath,manifest);await open("damaged");await writeFile(response.path,png);await open("current");
  // Symlink creation is not portable without elevated Windows developer permissions.
  if(process.platform!=="win32"){
   const stored=join(outputPath,"actual.png");await rename(response.path,stored);await symlink(stored,response.path);
   await open("damaged");await expect(copyContinuityPreview(response.path,join(root,"link-cache.png"),r.png)).rejects.toThrow(/复制件校验失败/);
   await unlink(response.path);await rename(stored,response.path);
   const storedManifest=join(outputPath,"actual.json");await rename(manifestPath,storedManifest);await symlink(storedManifest,manifestPath);
   await open("damaged");await unlink(manifestPath);await rename(storedManifest,manifestPath);
   const race=join(root,"race.txt"),replaced=join(root,"renamed.txt");await writeFile(race,"aaa");
   await expect(withRegularContinuityFile(race,3,async(file)=>{await rename(race,replaced);await writeFile(race,"bbb");const bytes=Buffer.alloc(3);await file.read(bytes,0,3,0);expect(bytes.toString()).toBe("aaa");})).rejects.toThrow(/已变化/);
   expect(await readFile(race,"utf8")).toBe("bbb");expect(await readFile(replaced,"utf8")).toBe("aaa");
  }
  await open("current");
  const src=media(r.basis.previous.assetId),srcBytes=await readFile(src);await writeFile(src,Buffer.concat([srcBytes,Buffer.from([0])]));
  await open("damaged");await writeFile(src,srcBytes);await open("current");

  // User explicitly selects a different predecessor take, so a genuine old receipt is historical,
  // not a reference for the newly adopted candidate. No locked or audio state is rewritten by open.
  const edit=async(edit:RevisionEdit)=>{s=project(await send({kind:"edit",...scope(),edit,operationId:randomUUID()}));};
  await edit({type:"setShotLock",shotId:"shot-a",locked:false});await edit({type:"adoptShotTake",takeId:"unused"});
  const changedBasis=s;const historical=await open("historical");
  expect(historical).toMatchObject({receipt:r,referenceId:r.receiptId,path:response.path});expect(project(await send({kind:"snapshot"}))).toEqual(changedBasis);
  await edit({type:"undo"});await edit({type:"undo"});await open("current");
  expect(s.timeline).toEqual(original.timeline);expect(s.production).toEqual(original.production);

  // Isolated test-only SQLite trigger aborts the real project registration after export.
  // External file remains, but reopening cannot establish this unregistered proof.
  const failedDir=join(root,"unregistered"),db=new DatabaseSync(join(directory,PROJECT_DB_FILENAME));
  try{db.exec("CREATE TRIGGER synthetic_fail_continuity BEFORE INSERT ON continuity_receipts BEGIN SELECT RAISE(ABORT,'synthetic registration failure'); END;");
   await expect(send({kind:"continuityReference",...scope(),shotId:"shot-b",outputPath:failedDir})).rejects.toThrow(/未登记.*无法恢复核对/);
  }finally{db.exec("DROP TRIGGER synthetic_fail_continuity");db.close();}
  const unregisteredPath=join(failedDir,"manifest.json"),unregistered=JSON.parse(await readFile(unregisteredPath,"utf8"));
  expect(unregistered.version).toBe(2);expect((await readFile(join(failedDir,"tail.png"))).length).toBe(unregistered.png.byteLength);
  const beforeFailureReopen=s;await send({kind:"close"});s=project(await send({kind:"open",directory}));expect(s).toEqual(beforeFailureReopen);
  await open("unverified","shot-b",unregisteredPath);await open("current");

  // Actual distinct project cannot acquire trusted status by importing an external manifest.
  const other=join(root,"other");const otherRepo=createProject(other,{title:"other",timeline:blank,episodes:[{id:"e",title:"e"}]},validateMcpTimeline);otherRepo.close();
  await send({kind:"close"});s=project(await send({kind:"open",directory:other}));await open("unverified");
  await send({kind:"close"});s=project(await send({kind:"open",directory}));await open("current");
  expect(s.timeline).toEqual(original.timeline);expect(s.production).toEqual(original.production);expect((await actualPcm("final")).equals(before)).toBe(true);expect(receipts()).toEqual(originalReceipts);
  for(const [id,path] of originals)expect((await readFile(media(id))).equals(await readFile(path))).toBe(true);
 }finally{decodeSpy.mockRestore();probeSpy.mockRestore();await send({kind:"close"}).catch(()=>{});await rm(root,{recursive:true,force:true});}
},90000);
