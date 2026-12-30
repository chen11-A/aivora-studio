import {it,expect} from "vitest";
import {mkdtemp,mkdir,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {createServer} from "node:http";
import {createProject,type ProjectCommand} from "../core";
import {currentAssetCandidates,type ReferenceRole} from "../film";
import {importMedia,renderPcm} from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {compileVoiceTracks,assertAppliedSubtitleVoices,type SubtitleDocument} from "../subtitles";
import {validateMcpTimeline} from "../mcp/scope";
import {buildAnimaticInput} from "./worker-animatic";
import type {WorkerEvent,WorkerEnvelope,WorkerRequest,WorkerResponse,RevisionEdit} from "./contracts";
import type {ComfyObjectInfo,ComfyWorkflow} from "../comfy";

const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
function ff(args:string[]){const r=spawnSync(tools.ffmpegPath,["-v","error","-nostdin","-threads","1","-filter_threads","1",...args],{windowsHide:true,maxBuffer:8*1024*1024});if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;}
async function transport(){
 let listener!:(event:{data:WorkerEnvelope})=>void,answer!:(r:WorkerEvent)=>void;
 const saved=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof listener)=>{listener=fn;},postMessage:(r:WorkerEvent)=>{if(!("ready" in r))answer(r);}}});
 try{await import("./worker");}finally{if(saved)Object.defineProperty(process,"parentPort",saved);else Reflect.deleteProperty(process,"parentPort");}
 return (request:WorkerRequest)=>new Promise<WorkerResponse>((resolve,reject)=>{const id=randomUUID();answer=r=>{if("ready" in r||r.id!==id)reject(Error("Unexpected reply"));else if(r.ok)resolve(r.response);else reject(Error(r.error));};listener({data:{id,request}});});
}
// Metadata-only synthetic loopback, using the existing reviewed direct VACE
// node classes. One explicit reference slot; no claimed multi-angle support.
const graph:ComfyWorkflow={
 "1":{class_type:"UNETLoader",inputs:{unet_name:"fixture.safetensors",weight_dtype:"default"}},
 "2":{class_type:"CLIPLoader",inputs:{clip_name:"fixture.safetensors",type:"wan",device:"default"}},
 "3":{class_type:"VAELoader",inputs:{vae_name:"fixture.safetensors"}},
 "4":{class_type:"CLIPTextEncode",inputs:{clip:["2",0],text:"fixture"}},
 "5":{class_type:"CLIPTextEncode",inputs:{clip:["2",0],text:""}},
 "6":{class_type:"LoadImage",inputs:{image:"__AIVORA_INPUT__"}},
 "7":{class_type:"WanVaceToVideo",inputs:{positive:["4",0],negative:["5",0],vae:["3",0],width:64,height:64,length:61,batch_size:1,strength:1,reference_image:["6",0]}},
 "8":{class_type:"KSampler",inputs:{model:["1",0],positive:["7",0],negative:["7",1],latent_image:["7",2],seed:1,steps:1,cfg:1,sampler_name:"euler",scheduler:"normal",denoise:1}},
 "9":{class_type:"TrimVideoLatent",inputs:{samples:["8",0],trim_amount:["7",3]}},
 "10":{class_type:"VAEDecode",inputs:{samples:["9",0],vae:["3",0]}},
 "11":{class_type:"CreateVideo",inputs:{images:["10",0],fps:30}},
 "12":{class_type:"SaveVideo",inputs:{video:["11",0],filename_prefix:"fixture",format:"mp4",codec:"h264"}},
};
const meta=(python_module:string,required:Record<string,unknown>,output:string[],output_node=false)=>({python_module,input:{required},output,output_node});
const choice=(value:string)=>[[value]],weight=choice("fixture.safetensors");
const objects:ComfyObjectInfo={
 UNETLoader:meta("nodes",{unet_name:weight,weight_dtype:choice("default")},["MODEL"]),
 CLIPLoader:meta("nodes",{clip_name:weight,type:choice("wan"),device:choice("default")},["CLIP"]),
 VAELoader:meta("nodes",{vae_name:weight},["VAE"]),CLIPTextEncode:meta("nodes",{clip:["CLIP"],text:["STRING"]},["CONDITIONING"]),
 LoadImage:meta("nodes",{image:[[]]},["IMAGE","MASK"]),
 WanVaceToVideo:meta("comfy_extras.nodes_wan",{positive:["CONDITIONING"],negative:["CONDITIONING"],vae:["VAE"],width:["INT"],height:["INT"],length:["INT"],batch_size:["INT"],strength:["FLOAT"],reference_image:["IMAGE"]},["CONDITIONING","CONDITIONING","LATENT","INT"]),
 KSampler:meta("nodes",{model:["MODEL"],positive:["CONDITIONING"],negative:["CONDITIONING"],latent_image:["LATENT"],seed:["INT"],steps:["INT"],cfg:["FLOAT"],sampler_name:choice("euler"),scheduler:choice("normal"),denoise:["FLOAT"]},["LATENT"]),
 TrimVideoLatent:meta("comfy_extras.nodes_wan",{samples:["LATENT"],trim_amount:["INT"]},["LATENT"]),VAEDecode:meta("nodes",{samples:["LATENT"],vae:["VAE"]},["IMAGE"]),
 CreateVideo:meta("comfy_extras.nodes_video",{images:["IMAGE"],fps:["FLOAT"]},["VIDEO"]),SaveVideo:meta("comfy_extras.nodes_video",{video:["VIDEO"],filename_prefix:["STRING"],format:choice("mp4"),codec:choice("h264")},["VIDEO"],true),
};
const timeline:TimelineDocument={version:1,width:64,height:64,frameRate:{num:30,den:1},audioMode:"mixed",tracks:[]};
async function setup(root:string){
 const directory=join(root,"project"),script="甲：走吧。",a=join(root,"a","same.png"),b=join(root,"b","same.png"),video=join(root,"shot.mp4"),voice=join(root,"voice.wav");
 await mkdir(join(root,"a"));await mkdir(join(root,"b"));
 ff(["-f","lavfi","-i","color=blue:s=64x64","-frames:v","1","-threads","1",a]);ff(["-f","lavfi","-i","color=red:s=64x64","-frames:v","1","-threads","1",b]);
 ff(["-f","lavfi","-i","testsrc2=s=64x64:r=30:d=2","-an","-c:v","libx264","-pix_fmt","yuv420p",video]);
 ff(["-f","lavfi","-i","sine=frequency=800:sample_rate=48000:duration=0.5","-c:a","pcm_f32le",voice]);
 const repo=createProject(directory,{title:"local reference slots",scriptText:script,timeline,episodes:[{id:"e",title:"第一集"}]},validateMcpTimeline);
 try{
  const run=(command:ProjectCommand<TimelineDocument>)=>repo.execute({expectedRevision:repo.snapshot().revision,operationId:randomUUID(),command});
  const assets=await Promise.all([a,video,voice].map(path=>importMedia(path,directory,tools)));const [blue,picture,speech]=assets;run({type:"addAssets",assets});
  const scriptRevision=repo.snapshot().film.scriptRevision,outlineId="o",proposalId="p";
  run({type:"setFilmOutline",outline:{id:outlineId,scriptRevision,scenes:[{id:"scene",episodeId:"e",title:"室内",locationId:"location"}],entities:[{id:"actor",kind:"character",name:"甲"},{id:"location",kind:"location",name:"室内"},{id:"prop",kind:"prop",name:"甲"}],beats:[{id:"b",sceneId:"scene",kind:"dialogue",text:"走吧。",sourceStart:0,sourceEnd:script.length,speakerId:"actor",props:["prop"]}]}});
  run({type:"addDirectorProposal",proposal:{id:proposalId,scriptRevision,outlineId,shots:[{id:"shot",sceneId:"scene",title:"说话",beatIds:["b"],lines:[{beatId:"b",speakerId:"actor",text:"走吧。"}],referenceEntityIds:["actor","location","prop"],durationTick:480000}]}});run({type:"adoptDirectorProposal",proposalId});
  run({type:"addAssetCandidate",candidate:{id:"old-primary",entityId:"actor",assetId:blue!.id,role:"primary",scriptRevision,outlineId}});run({type:"adoptAssetCandidate",candidateId:"old-primary"});
  const take={id:"old-take",shotId:"shot",assetId:picture!.id,scriptRevision,outlineId,proposalId,referenceCandidateIds:["old-primary"],sourceInTick:0,sourceOutTick:480000};run({type:"addShotTake",take});
  const videoTimeline:TimelineDocument={...timeline,tracks:[{id:"v",kind:"video",clips:[{id:"placed",shotId:"shot",takeId:take.id,assetId:picture!.id,sourceInTick:0,sourceOutTick:480000,timelineStartTick:0,audio:{participation:"mute"}}]}]};run({type:"adoptShotTake",takeId:take.id,timeline:videoTimeline});
  const doc:SubtitleDocument={version:1,language:"zh-CN",lines:[{id:"line",beatId:"b",shotId:"shot",takeId:take.id,originClipId:"placed",videoAssetId:picture!.id,sourceInTick:60000,sourceOutTick:300000,sourceText:"走吧。",variants:[{language:"zh-CN",text:"走吧。",revision:0,manual:true,voice:{assetId:speech!.id,sourceInTick:0,sourceOutTick:120000}},{language:"en",text:"Let's go.",revision:0,manual:true}]}]};
  run({type:"setEpisodeSubtitles",episodeId:"e",document:doc});run({type:"replaceTimeline",timeline:{...videoTimeline,tracks:[...videoTimeline.tracks,...compileVoiceTracks(doc,compileTimeline(videoTimeline),repo.snapshot().assets)]}});
  run({type:"setShotLock",shotId:"shot",locked:true});
  return {directory,a,b,video,voice,blue:blue!,picture:picture!,speech:speech!,doc};
 }finally{repo.close();}
}
it("real Worker/SQLite adopts independent mother/variant purposes, explicitly binds same-name reference bytes and keeps adopted picture/voice",async()=>{
 const root=await mkdtemp(join(tmpdir(),"aivora-reference-purpose-")),send=await transport();
 const calls:string[]=[];const server=createServer((req,res)=>{calls.push(`${req.method} ${req.url}`);res.setHeader("Content-Type","application/json");
  if(req.url==="/system_stats")res.end(JSON.stringify({system:{comfyui_version:"synthetic"},devices:[{name:"test CPU",type:"cpu"}]}));else if(req.url==="/object_info")res.end(JSON.stringify(objects));else {res.statusCode=404;res.end("{}");}});
 try{
  const f=await setup(root);const project=(r:WorkerResponse)=>{if(r.kind!=="project")throw Error("Expected project");return r.snapshot;};
  let s=project(await send({kind:"open",directory:f.directory}));const original=s;let expectedProduction=original.production;
  expect(original.production.takeSelections).toEqual([{shotId:"shot",takeId:"old-take",locked:true}]);
  const scope=()=>({projectId:s.project.id,revision:s.revision}),resolveMedia=(id:string)=>join(f.directory,s.assets.find(a=>a.id===id)!.relativePath);
  const edit=async(edit:RevisionEdit)=>{s=project(await send({kind:"edit",...scope(),edit,operationId:randomUUID()}));};
  const unchanged=()=>{expect(s.timeline).toEqual(original.timeline);expect(s.production).toEqual(expectedProduction);assertAppliedSubtitleVoices(s.timeline,f.doc,s.assets);};
  const rejected=async(edit:RevisionEdit,message:RegExp)=>{await expect(send({kind:"edit",...scope(),edit,operationId:randomUUID()})).rejects.toThrow(message);expect(project(await send({kind:"snapshot"}))).toEqual(s);};
  const mixedBefore=join(root,"before.wav");await renderPcm(compileTimeline(s.timeline),resolveMedia,mixedBefore,tools);
  s=project(await send({kind:"import",...scope(),paths:[f.b],mediaKind:"reference"}));const red=s.assets.find(a=>a.kind==="image"&&a.id!==f.blue.id)!;
  expect(red.name).toBe(f.blue.name);expect(red.sha256).not.toBe(f.blue.sha256);expect((await readFile(resolveMedia(red.id))).equals(await readFile(f.b))).toBe(true);
  async function add(assetId:string,role?:ReferenceRole,variantId?:string,entityId="actor",adopt=true){await edit({type:"addAssetCandidate",entityId,assetId,...(role===undefined?{}:{role}),...(variantId===undefined?{}:{variantId})});const c=s.film.candidates.at(-1)!;if(adopt)await edit({type:"adoptAssetCandidate",candidateId:c.id});unchanged();return c;}
  const nextPrimary=await add(red.id,undefined,undefined,"actor",false);expect(nextPrimary.role).toBe("primary");
  const face=await add(red.id,"face"),full=await add(f.blue.id,"full-body"),side=await add(red.id,"side-view");
  await edit({type:"addFilmVariant",entityId:"actor",name:"雨夜"});const rain=s.film.variants.at(-1)!;
  const rainFace=await add(f.blue.id,"face",rain.id),rainFull=await add(red.id,"full-body",rain.id);
  await edit({type:"addFilmVariant",entityId:"actor",name:"白天"});const day=s.film.variants.at(-1)!;
  const dayFace=await add(red.id,"face",day.id),location=await add(f.blue.id,"environment",undefined,"location"),prop=await add(red.id,"prop",undefined,"prop"),propPrimary=await add(f.blue.id,"primary",undefined,"prop");
  const selected=()=>currentAssetCandidates(s.film).map(c=>c.id);
  expect(selected()).toEqual(["old-primary",face.id,full.id,side.id,rainFace.id,rainFull.id,dayFace.id,location.id,prop.id,propPrimary.id]);
  const faceEdit={type:"addAssetCandidate" as const,entityId:"actor",assetId:red.id};
  for(const role of [null,"unknown","environment",42])await rejected({...faceEdit,role} as unknown as RevisionEdit,/用途或实体/);
  await rejected({...faceEdit,role:"face"},/已加入/);await rejected({...faceEdit,entityId:"location",role:"face"},/用途或实体/);await rejected({...faceEdit,entityId:"prop",role:"full-body"},/用途或实体/);
  await rejected({...faceEdit,entityId:"location",role:"environment",variantId:rain.id},/变体/);
  // Only the chosen purpose + version slot changes, even if another reference uses these bytes.
  await edit({type:"adoptAssetCandidate",candidateId:nextPrimary.id});expect(selected()).toEqual([nextPrimary.id,face.id,full.id,side.id,rainFace.id,rainFull.id,dayFace.id,location.id,prop.id,propPrimary.id]);unchanged();
  await edit({type:"undo"});expect(selected()[0]).toBe("old-primary");unchanged();
  await edit({type:"redo"});expect(selected()[0]).toBe(nextPrimary.id);unchanged();await edit({type:"undo"});
  const beforeClose=s;await send({kind:"close"});s=project(await send({kind:"open",directory:f.directory}));expect(s).toEqual(beforeClose);unchanged();
  expect(buildAnimaticInput(s).input.shots[0]!.reference?.assetId).toBe(f.blue.id);
  // Current roles retain their exact candidate and byte evidence in the real local pixel checker.
  const refs=await send({kind:"referenceInspect",...scope(),requireTransparency:false});if(refs.kind!=="referenceInspect")throw Error("Expected actual reference check");
  expect(refs.inspections.map(r=>r.candidateId)).toEqual(selected());expect(refs.inspections.every(r=>r.status==="valid"&&r.alpha?.opaque===4096)).toBe(true);
  const sameBytes=refs.inspections.filter(r=>["old-primary",propPrimary.id].includes(r.candidateId));
  expect(sameBytes).toHaveLength(2);expect(sameBytes.every(r=>r.sha256===f.blue.sha256&&r.entityName==="甲"&&r.role==="primary")).toBe(true);expect(sameBytes[0]!.inspectionDigest).not.toBe(sameBytes[1]!.inspectionDigest);
  const check=[face,rainFace].map(c=>refs.inspections.find(r=>r.candidateId===c.id)!);expect(check.map(r=>[r.role,r.variantId,r.sha256])).toEqual([["face",undefined,red.sha256],["face",rain.id,f.blue.sha256]]);
  const sheetPath=join(root,"actual.png"),sheet=await send({kind:"referenceSheet",...scope(),inspectionDigests:check.map(r=>r.inspectionDigest),requireTransparency:false,outputPath:sheetPath});
  if(sheet.kind!=="referenceSheet")throw Error("Expected real contact sheet");expect(sheet.sheet.tiles.map(t=>t.candidateId)).toEqual([face.id,rainFace.id]);expect(sheet.sheet.width).toBe(640);
  const pixels=ff(["-i",sheetPath,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"]);const pixel=(x:number)=>[...pixels.subarray((120*640+x)*3,(120*640+x)*3+3)];expect(pixel(160)[0]).toBeGreaterThan(200);expect(pixel(160)[2]).toBeLessThan(20);expect(pixel(480)[2]).toBeGreaterThan(200);expect(pixel(480)[0]).toBeLessThan(20);
  // Actual WorkerComfy prepares only the expressly chosen candidate, verifies the
  // managed bytes, and reads metadata; never posts, uploads, or creates remote work.
  await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});const address=server.address();if(!address||typeof address==="string")throw Error("no loopback fixture");
  const origin=`http://127.0.0.1:${address.port}`,path=join(root,"graph.json");await writeFile(path,JSON.stringify(graph));
  async function review(candidateId:string){const chosen=await send({kind:"comfyChooseWorkflow",...scope(),path});if(chosen.kind!=="comfyWorkflow")throw Error("Expected selected workflow");return send({kind:"comfyPrepare",...scope(),ticket:chosen.workflow.ticket,origin,shotId:"shot",referenceSlots:[{nodeId:"6",candidateId}]});}
  // Locked take and all voice data survived every reference edit and reopen.
  await expect(review(face.id)).rejects.toThrow(/参考或锁定/);expect(calls).toEqual([]);
  await edit({type:"setShotLock",shotId:"shot",locked:false});expectedProduction={...original.production,takeSelections:[{shotId:"shot",takeId:"old-take",locked:false}]};unchanged();
  for(const [candidateId,asset,name] of [[face.id,red,"甲（角色） · 母资产 · 正脸"],[rainFace.id,f.blue,"甲（角色） · 版本 雨夜 · 正脸"],
    ["old-primary",f.blue,"甲（角色） · 母资产 · 主要参考"],[propPrimary.id,f.blue,"甲（道具） · 母资产 · 主要参考"]] as const){
   const result=await review(candidateId);if(result.kind!=="comfyPrepared")throw Error("Expected prepared binding");expect(result.review.bindings).toEqual([{nodeId:"6",role:"reference-image",assetId:asset.id,sha256:asset.sha256,name:`${name} · same.png (${asset.sha256.slice(0,12)})`}]);
  }
  await expect(review(nextPrimary.id)).rejects.toThrow(/参考或锁定/);expect(calls).toEqual(Array.from({length:4},()=>["GET /system_stats","GET /object_info"]).flat());
  expect(project(await send({kind:"snapshot"}))).toEqual(s);unchanged();
  const mixedAfter=join(root,"after.wav");await renderPcm(compileTimeline(s.timeline),resolveMedia,mixedAfter,tools);const decode=(p:string)=>ff(["-i",p,"-c:a","pcm_f32le","-f","f32le","-"]);const before=decode(mixedBefore);expect(before.some(x=>x!==0)).toBe(true);expect(decode(mixedAfter).equals(before)).toBe(true);
  for(const [asset,path] of [[f.blue,f.a],[red,f.b],[f.picture,f.video],[f.speech,f.voice]] as const)expect((await readFile(resolveMedia(asset.id))).equals(await readFile(path))).toBe(true);
 }finally{await send({kind:"close"}).catch(()=>{});server.closeAllConnections();if(server.listening)await new Promise<void>(r=>server.close(()=>r()));await rm(root,{recursive:true,force:true});}
},90000);
