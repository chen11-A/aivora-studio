import { createServer,type IncomingMessage,type Server,type ServerResponse } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync,readFileSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,beforeEach,describe,expect,it } from "vitest";
import { inspectComfy,prepareComfyJob,validateComfyWorkflow,ComfyLedger,submitComfyJob,pollComfyJob,cancelComfyJob,
  type ComfyJobDependencies,type PreparedComfyJob,type ComfyWorkflow,type ComfyBinding,type TrustedComfyInstance,type ComfyObjectInfo } from "./index";
import { sha256,vaceTailHoldFrames } from "./workflow";
import { createProject,openProject,type ProjectCommand } from "../core";
import { importMedia,probeMedia } from "../media";
import type { TimelineDocument } from "../timeline";
import { prepareShotComfy,dispatchShotComfy,recoverShotComfy,cancelShotComfy,type ShotComfyDependencies } from "../production/comfy-shot-job";
import type { SceneStage } from "../stage";
import {createStageProposal,plannedStageBinding,stagePlanningContext} from "../stage/planning";
import { WorkerComfy } from "../app/worker-comfy";
import { verifyAdoption } from "./fixtures/verify-adoption";
const tools={ffmpegPath:process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg",ffprobePath:process.env.AIVORA_FFPROBE_PATH||process.env.FFPROBE_PATH||"ffprobe"};
const target={projectId:"test-project",targetId:"shot",revision:"rev-1"};
const moduleCore="nodes",moduleVideo="comfy_extras.nodes_video",moduleWan="comfy_extras.nodes_wan";
const meta=(python_module:string,required:Record<string,unknown>,output:string[],optional:Record<string,unknown>={},output_node=false)=>({python_module,input:{required,optional},output,output_node});
const metadata:ComfyObjectInfo={
  UNETLoader:meta(moduleCore,{unet_name:[["wan2.1_vace_1.3B_fp16.safetensors"]],weight_dtype:[["default"]]},["MODEL"]),
  CLIPLoader:meta(moduleCore,{clip_name:[["umt5.safetensors"]],type:[["wan"]],device:[["default"]]},["CLIP"]),
  VAELoader:meta(moduleCore,{vae_name:[["wan_vae.safetensors"]]},["VAE"]),
  CLIPTextEncode:meta(moduleCore,{clip:["CLIP"],text:["STRING"]},["CONDITIONING"]),
  LoadVideo:meta(moduleVideo,{file:[[]]},["VIDEO"]),
  GetVideoComponents:meta(moduleVideo,{video:["VIDEO"]},["IMAGE","AUDIO","FLOAT"]),
  LoadImage:meta(moduleCore,{image:[[]]},["IMAGE","MASK"]),
  WanVaceToVideo:meta(moduleWan,{positive:["CONDITIONING"],negative:["CONDITIONING"],vae:["VAE"],width:["INT",{min:16,max:2048}],height:["INT",{min:16,max:2048}],
    length:["INT",{min:1,max:300}],batch_size:["INT",{min:1,max:4}],strength:["FLOAT",{min:0,max:1000}]},["CONDITIONING","CONDITIONING","LATENT","INT"],
    {control_video:["IMAGE"],reference_image:["IMAGE"],control_masks:["MASK"]}),
  KSampler:meta(moduleCore,{model:["MODEL"],positive:["CONDITIONING"],negative:["CONDITIONING"],latent_image:["LATENT"],seed:["INT"],steps:["INT",{min:1,max:100}],cfg:["FLOAT"],sampler_name:[["euler"]],scheduler:[["normal"]],denoise:["FLOAT"]},["LATENT"]),
  TrimVideoLatent:meta(moduleWan,{samples:["LATENT"],trim_amount:["INT"]},["LATENT"]),
  VAEDecode:meta(moduleCore,{samples:["LATENT"],vae:["VAE"]},["IMAGE"]),
  CreateVideo:meta(moduleVideo,{images:["IMAGE"],fps:["FLOAT"]},["VIDEO"],{audio:["AUDIO"]}),
  SaveVideo:meta(moduleVideo,{video:["VIDEO"],filename_prefix:["STRING"],format:[["mp4"]],codec:[["h264","auto"]]},["VIDEO"],{},true),
  CheckpointLoaderSimple:meta(moduleCore,{ckpt_name:[["fixture.safetensors"]]},["MODEL","CLIP","VAE"]),
  EmptyLatentImage:meta(moduleCore,{width:["INT"],height:["INT"],batch_size:["INT"]},["LATENT"]),
  SaveImage:meta(moduleCore,{images:["IMAGE"],filename_prefix:["STRING"]},[],{},true),
};
function graphVideo():ComfyWorkflow{return {
  "1":{class_type:"UNETLoader",inputs:{unet_name:"wan2.1_vace_1.3B_fp16.safetensors",weight_dtype:"default"}},
  "2":{class_type:"CLIPLoader",inputs:{clip_name:"umt5.safetensors",type:"wan",device:"default"}},
  "3":{class_type:"VAELoader",inputs:{vae_name:"wan_vae.safetensors"}},
  "4":{class_type:"CLIPTextEncode",inputs:{clip:["2",0],text:"测试动作"}},
  "5":{class_type:"CLIPTextEncode",inputs:{clip:["2",0],text:""}},
  "6":{class_type:"LoadVideo",inputs:{file:"__AIVORA_INPUT__"}},
  "7":{class_type:"GetVideoComponents",inputs:{video:["6",0]}},
  "8":{class_type:"LoadImage",inputs:{image:"__AIVORA_INPUT__"}},
  "9":{class_type:"WanVaceToVideo",inputs:{positive:["4",0],negative:["5",0],vae:["3",0],width:64,height:64,length:25,batch_size:1,strength:1,
    control_video:["7",0],reference_image:["8",0]}},
  "10":{class_type:"KSampler",inputs:{model:["1",0],positive:["9",0],negative:["9",1],latent_image:["9",2],seed:1,steps:4,cfg:3,sampler_name:"euler",scheduler:"normal",denoise:1}},
  "11":{class_type:"TrimVideoLatent",inputs:{samples:["10",0],trim_amount:["9",3]}},
  "12":{class_type:"VAEDecode",inputs:{samples:["11",0],vae:["3",0]}},
  "13":{class_type:"CreateVideo",inputs:{images:["12",0],fps:24}},
  "14":{class_type:"SaveVideo",inputs:{video:["13",0],filename_prefix:"user-supplied-path",format:"mp4",codec:"h264"}},
};}
function graphImage():ComfyWorkflow{return {
  "1":{class_type:"CheckpointLoaderSimple",inputs:{ckpt_name:"fixture.safetensors"}},
  "2":{class_type:"CLIPTextEncode",inputs:{clip:["1",1],text:"测试图片"}},
  "3":{class_type:"CLIPTextEncode",inputs:{clip:["1",1],text:""}},
  "4":{class_type:"EmptyLatentImage",inputs:{width:64,height:64,batch_size:1}},
  "5":{class_type:"KSampler",inputs:{model:["1",0],positive:["2",0],negative:["3",0],latent_image:["4",0],seed:1,steps:4,cfg:3,sampler_name:"euler",scheduler:"normal",denoise:1}},
  "6":{class_type:"VAEDecode",inputs:{samples:["5",0],vae:["1",2]}},
  "7":{class_type:"SaveImage",inputs:{images:["6",0],filename_prefix:"fixture"}},
};}
let dir:string,ledger:ComfyLedger,server:Server,instance:TrustedComfyInstance;
let png:Buffer,mp4:Buffer;
let objects:ComfyObjectInfo,received:Map<string,Buffer>,calls:string[],submitted:ComfyWorkflow|null,native:string|null,completed:boolean,cancelled:boolean,loseResponse:boolean,wrongPath:boolean,corruptUpload:boolean,hang:boolean,redirect:boolean,alterHistory:boolean;
function generate(args:string[]):Buffer{
  const p=spawnSync(tools.ffmpegPath,["-hide_banner","-nostdin","-v","error","-threads","1","-filter_threads","1",...args],{windowsHide:true});
  if(p.status!==0)throw p.error??new Error(p.stderr.toString());
  return p.stdout;
}
function json(res:ServerResponse,value:unknown,status=200){res.writeHead(status,{"Content-Type":"application/json"});res.end(JSON.stringify(value));}
async function requestBody(req:IncomingMessage):Promise<Buffer>{const parts:Buffer[]=[];for await(const p of req)parts.push(Buffer.from(p));return Buffer.concat(parts);}
async function route(req:IncomingMessage,res:ServerResponse){
  const url=new URL(req.url!,"http://127.0.0.1");
  calls.push(`${req.method} ${url.pathname}`);
  if(url.pathname==="/system_stats"){
    if(hang)return;
    if(redirect){res.writeHead(302,{Location:"http://example.invalid"});res.end();return;}
    json(res,{system:{comfyui_version:"synthetic-test-server",argv:["private-arg-not-returned"]},devices:[{name:"synthetic CPU",type:"cpu",vram_total:0,vram_free:0}]});return;
  }
  if(url.pathname==="/object_info"){json(res,objects);return;}
  if(url.pathname==="/upload/image"&&req.method==="POST"){
    const body=await requestBody(req);
    const boundary=req.headers["content-type"]!.split("boundary=")[1]!;
    const endHeader=body.indexOf(Buffer.from("\r\n\r\n"));
    const header=body.subarray(0,endHeader).toString("utf8");
    const filename=/filename="([^"]+)"/.exec(header)![1]!;
    const end=body.indexOf(Buffer.from("\r\n--"+boundary),endHeader+4);
    received.set(filename,body.subarray(endHeader+4,end));
    json(res,{name:filename,subfolder:"",type:"input"});return;
  }
  if(url.pathname==="/view"){
    const f=url.searchParams.get("filename")!;
    if(url.searchParams.get("type")==="input"){
      res.end(corruptUpload?Buffer.from("wrong"):received.get(f));return;
    }
    res.end(f.endsWith(".png")?png:mp4);return;
  }
  if(url.pathname==="/prompt"&&req.method==="POST"){
    const body=JSON.parse((await requestBody(req)).toString("utf8"));
    submitted=body.prompt;native=body.prompt_id;
    if(loseResponse){req.socket.destroy();return;}
    json(res,{prompt_id:native,number:1,node_errors:{}});return;
  }
  if(url.pathname===`/history/${native}`){
    if(!completed&&!cancelled){json(res,{});return;}
    const outputNode=Object.entries(submitted!).find(([,n])=>["SaveImage","SaveVideo"].includes(n.class_type))!;
    const output=outputNode[1];
    const filename=wrongPath?"../escape.mp4":`${output.inputs.filename_prefix}_00001_.${output.class_type==="SaveImage"?"png":"mp4"}`;
    const graph=structuredClone(submitted!);
    if(alterHistory)graph["4"]!.inputs.text="unexpected";
    json(res,{[native!]:{prompt:[1,native,graph,{},[]],status:{status_str:cancelled?"error":"success",completed:!cancelled,
      messages:cancelled?[["execution_interrupted",{}]]:[]},outputs:{[outputNode[0]]:{images:[{filename,subfolder:"",type:"output"}]}}}});return;
  }
  if(url.pathname==="/queue"){json(res,{queue_running:native?[[1,native,submitted,{},[]]]:[],queue_pending:[]});return;}
  if(url.pathname===`/api/jobs/${native}/cancel`&&req.method==="POST"){cancelled=true;json(res,{cancelled:true});return;}
  json(res,{error:"unknown"},404);
}
beforeEach(async()=>{
  dir=mkdtempSync(join(tmpdir(),"aivora-comfy-test-"));ledger=new ComfyLedger(join(dir,"jobs.sqlite"));
  generate(["-f","lavfi","-i","color=c=red:s=64x64","-frames:v","1","-c:v","png","-threads","1",join(dir,"ref.png")]);
  generate(["-f","lavfi","-i","testsrc2=s=64x64:r=24","-frames:v","25","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",join(dir,"control.mp4")]);
  png=readFileSync(join(dir,"ref.png"));mp4=readFileSync(join(dir,"control.mp4"));
  objects=structuredClone(metadata);received=new Map();calls=[];submitted=null;native=null;completed=false;cancelled=false;loseResponse=false;wrongPath=false;corruptUpload=false;hang=false;redirect=false;alterHistory=false;
  server=createServer((req,res)=>{void route(req,res).catch(()=>{res.destroy();});});
  await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  const address=server.address();if(!address||typeof address==="string")throw new Error("test HTTP listener unavailable");
  instance={origin:`http://127.0.0.1:${address.port}`,instanceId:"local-approved-test",revision:"1"};
});
afterEach(async()=>{
  ledger.close();server?.closeAllConnections();if(server)await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(dir,{recursive:true,force:true});
});
function bindings():ComfyBinding[]{return [
  {assetId:"control",sha256:sha256(mp4),mimeType:"video/mp4",nodeId:"6",role:"control-video"},
  {assetId:"image",sha256:sha256(png),mimeType:"image/png",nodeId:"8",role:"reference-image"},
];}
function videoJob(attempt="attempt"){return prepareComfyJob(instance,target,attempt,graphVideo(),bindings(),"14");}
function deps(job:PreparedComfyJob,override:Partial<ComfyJobDependencies>={}):ComfyJobDependencies{
  return {ledger,currentInstance:()=>instance,currentTarget:()=>target,currentBasis:()=>true,resolveAsset:id=>join(dir,id==="control"?"control.mp4":"ref.png"),mediaTools:tools,
    timeoutMs:1500,approvedJobId:job.id,...override};
}
describe("actual local HTTP ComfyUI contract, synthetic server and real media fixtures",()=>{
  it("reads system_stats and only reviewed nodes, reports metadata not GPU success",async()=>{
    const result=await inspectComfy(instance,{currentInstance:()=>instance,timeoutMs:1000});
    expect(result.status).toBe("metadata-only");expect(result.devices[0]).toMatchObject({type:"cpu",vramTotal:0});
    expect(JSON.stringify(result)).not.toContain("private-arg-not-returned");
    expect(calls).toEqual(["GET /system_stats","GET /object_info"]);
  });
  it("rejects non-loopback, arbitrary port/scope, redirect and timeout without another host",async()=>{
    for(const origin of ["http://localhost:8188","http://127.1:8188","http://127.0.0.1:0","http://127.0.0.1:65536","http://127.0.0.1:8188/path","https://127.0.0.1:8188","http://example.invalid:8188","http://127.0.0.1:8188@evil.invalid"]){
      const unsafe={...instance,origin};await expect(inspectComfy(unsafe,{currentInstance:()=>unsafe,timeoutMs:100})).rejects.toThrow("回环");
    }
    await expect(inspectComfy(instance,{currentInstance:()=>({...instance,origin:"http://127.0.0.1:1"}),timeoutMs:100})).rejects.toThrow("实例");
    redirect=true;
    await expect(inspectComfy(instance,{currentInstance:()=>instance,timeoutMs:1000})).rejects.toThrow("HTTP 302");
    redirect=false;hang=true;
    await expect(inspectComfy(instance,{currentInstance:()=>instance,timeoutMs:50})).rejects.toThrow("超时");
    expect(calls).toEqual(["GET /system_stats","GET /system_stats"]);
  });
  it("missing node/model, unsupported or disconnected controls all fail before upload/prompt",async()=>{
    const missing=videoJob();delete objects.WanVaceToVideo;
    await expect(submitComfyJob(missing,deps(missing))).rejects.toThrow("缺少");
    objects=structuredClone(metadata);objects.UNETLoader!.input.required!.unet_name=[["wrong.safetensors"]];
    await expect(submitComfyJob(missing,deps(missing))).rejects.toThrow("模型未准备");
    const graph=graphVideo();graph["9"]!.inputs.control_video=["8",0];
    expect(()=>prepareComfyJob(instance,target,"bad",graph,bindings(),"14")).toThrow();
    const unused=graphVideo();unused["10"]!.inputs.positive=["4",0];unused["10"]!.inputs.negative=["5",0];
    expect(()=>prepareComfyJob(instance,target,"bad",unused,bindings(),"14")).toThrow("消费");
    const unknown=graphVideo();unknown["6"]!.class_type="UnreviewedNode";
    expect(()=>prepareComfyJob(instance,target,"bad",unknown,bindings(),"14")).toThrow("未审核");
    expect(calls.every(x=>x.startsWith("GET"))).toBe(true);
  });
  it("preflights actual guide clock and full frame coverage before any upload, reserve or prompt",async()=>{
    const cases=[
      {frames:192,rate:24,length:81,fps:16,error:"截断或补帧"},
      {frames:65,rate:16,length:81,fps:16,error:"截断或补帧"},
      {frames:81,rate:24,length:81,fps:16,error:"帧率"},
      {frames:80,rate:16,length:80,fps:16,error:"4n+1"},
    ];
    for(const [i,c] of cases.entries()){
      const path=join(dir,`timing-${i}.mp4`);
      generate(["-f","lavfi","-i",`testsrc2=s=64x64:r=${c.rate}`,"-frames:v",String(c.frames),"-c:v","libx264","-threads","1","-pix_fmt","yuv420p",path]);
      mp4=readFileSync(path);
      const graph=graphVideo();graph["9"]!.inputs.length=c.length;graph["13"]!.inputs.fps=c.fps;
      const job=prepareComfyJob(instance,target,`timing-${i}`,graph,bindings(),"14");
      await expect(submitComfyJob(job,deps(job,{resolveAsset:id=>id==="control"?path:join(dir,"ref.png")}))).rejects.toThrow(c.error);
      expect(ledger.find(job.id)).toBeUndefined();
    }
    const path=join(dir,"aligned.mp4");
    generate(["-f","lavfi","-i","testsrc2=s=64x64:r=16","-frames:v","81","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",path]);
    mp4=readFileSync(path);
    const graph=graphVideo();graph["9"]!.inputs.length=81;graph["13"]!.inputs.fps=["7",2];
    const aligned=()=>prepareComfyJob(instance,target,crypto.randomUUID(),graph,bindings(),"14");
    const overrides={resolveAsset:(id:string)=>id==="control"?path:join(dir,"ref.png")};
    graph["9"]!.inputs.batch_size=2;
    const multi=aligned();await expect(submitComfyJob(multi,deps(multi,overrides))).rejects.toThrow("单批次");
    graph["9"]!.inputs.batch_size=1;graph["11"]!.inputs.trim_amount=0;
    const wrongTrim=aligned();await expect(submitComfyJob(wrongTrim,deps(wrongTrim,overrides))).rejects.toThrow("参考 latent");
    expect(calls.every(c=>c.startsWith("GET"))).toBe(true);
    expect(received.size).toBe(0);expect(ledger.find(multi.id)).toBeUndefined();expect(ledger.find(wrongTrim.id)).toBeUndefined();
    graph["11"]!.inputs.trim_amount=["9",3];
    const valid=aligned();expect((await submitComfyJob(valid,deps(valid,overrides))).kind).toBe("pending");
    expect(received.get(String(submitted!["6"]!.inputs.file))).toEqual(mp4);
    expect(submitted!["9"]!.inputs.length).toBe(81);expect(submitted!["13"]!.inputs.fps).toEqual(["7",2]);
    expect(calls.filter(c=>c==="POST /prompt")).toHaveLength(1);
  },30000);
  it("rejects unapproved center crop before upload and permits exact same-aspect resize; rejects wrong return dimensions",async()=>{
    const path=join(dir,"wide-guide.mp4");
    generate(["-f","lavfi","-i","testsrc2=s=160x90:r=24","-frames:v","25","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",path]);
    mp4=readFileSync(path);
    expect((await probeMedia(path,tools)).video).toMatchObject({width:160,height:90,frameCount:25});
    const graph=graphVideo();
    const overrides={resolveAsset:(id:string)=>id==="control"?path:join(dir,"ref.png")};
    const invalid=prepareComfyJob(instance,target,"crop",graph,bindings(),"14");
    await expect(submitComfyJob(invalid,deps(invalid,overrides))).rejects.toThrow("画幅");
    expect(calls.every(c=>c.startsWith("GET"))).toBe(true);expect(received.size).toBe(0);expect(ledger.find(invalid.id)).toBeUndefined();
    graph["9"]!.inputs.width=256;graph["9"]!.inputs.height=144;
    // A real MP4 may announce only its first H264 dimensions, while later decoded frames have another size.
    const mixed=join(dir,"mixed.mp4");
    for(const [name,size,count] of [["first","256x144",12],["last","256x256",13]] as const){
      generate(["-f","lavfi","-i",`color=c=blue:s=${size}:r=24`,"-frames:v",String(count),"-c:v","libx264","-threads","1","-pix_fmt","yuv420p",join(dir,name+".mp4")]);
    }
    const concat=join(dir,"concat.txt");writeFileSync(concat,"file 'first.mp4'\nfile 'last.mp4'\n");
    generate(["-f","concat","-safe","1","-i",concat,"-c","copy",mixed]);
    // Ordinary-media compatibility retained; a normal cached read cannot bypass subsequent strict control check.
    expect((await probeMedia(mixed,tools)).video).toMatchObject({width:256,height:144,frameCount:25});
    mp4=readFileSync(mixed);
    const mixedJob=prepareComfyJob(instance,target,"mixed-guide",graph,bindings(),"14");
    await expect(submitComfyJob(mixedJob,deps(mixedJob,{resolveAsset:id=>id==="control"?mixed:join(dir,"ref.png")}))).rejects.toThrow("宽高不一致");
    expect(calls.every(c=>c.startsWith("GET"))).toBe(true);expect(received.size).toBe(0);expect(ledger.find(mixedJob.id)).toBeUndefined();
    mp4=readFileSync(path);
    const valid=prepareComfyJob(instance,target,"same-ratio",graph,bindings(),"14");
    expect((await submitComfyJob(valid,deps(valid,overrides))).kind).toBe("pending");
    expect(received.get(String(submitted!["6"]!.inputs.file))).toEqual(mp4);
    mp4=readFileSync(mixed);completed=true;
    expect((await pollComfyJob(valid,deps(valid))).kind).toBe("unknown");expect(ledger.find(valid.id)?.state).toBe("accepted");
    const wrong=join(dir,"wrong-shape.mp4");
    generate(["-f","lavfi","-i","color=c=green:s=256x256:r=24","-frames:v","25","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",wrong]);
    mp4=readFileSync(wrong);completed=true;
    expect((await pollComfyJob(valid,deps(valid))).kind).toBe("unknown");expect(ledger.find(valid.id)?.state).toBe("accepted");
    const sameRatioWrongSize=join(dir,"wrong-size.mp4");
    generate(["-f","lavfi","-i","color=c=green:s=160x90:r=24","-frames:v","25","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",sameRatioWrongSize]);
    mp4=readFileSync(sameRatioWrongSize);
    expect((await pollComfyJob(valid,deps(valid))).kind).toBe("unknown");expect(ledger.find(valid.id)?.state).toBe("accepted");
    const right=join(dir,"wide-return.mp4");
    generate(["-f","lavfi","-i","color=c=blue:s=256x144:r=24","-frames:v","25","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",right]);mp4=readFileSync(right);
    expect(await pollComfyJob(valid,deps(valid))).toMatchObject({kind:"candidate",candidate:{sha256:sha256(mp4),probe:{video:{width:256,height:144}}}});
    expect(calls.filter(c=>c==="POST /prompt")).toHaveLength(1);
  },30000);
  it("uploads true control MP4 and reference PNG independently, verifies stored bytes and submits one native prompt; recover after reopen",async()=>{
    const job=videoJob();expect(validateComfyWorkflow(job,objects)["9"]?.inputs.control_video).toEqual(["7",0]);
    const start=await submitComfyJob(job,deps(job));expect(start.kind).toBe("pending");
    expect(native).toBe(ledger.find(job.id)?.native_id);
    expect(submitted!["6"]!.inputs.file).toMatch(/\.mp4$/);expect(submitted!["8"]!.inputs.image).toMatch(/\.png$/);
    expect(received.get(String(submitted!["6"]!.inputs.file))).toEqual(mp4);
    expect(received.get(String(submitted!["8"]!.inputs.image))).toEqual(png);
    expect(submitted!["9"]!.inputs.control_video).toEqual(["7",0]);
    expect(submitted!["9"]!.inputs.reference_image).toEqual(["8",0]);
    expect(calls.filter(x=>x==="POST /prompt")).toHaveLength(1);
    ledger.close();ledger=new ComfyLedger(join(dir,"jobs.sqlite"));
    await expect(submitComfyJob(job,deps(job))).rejects.toThrow("重复");
    expect((await pollComfyJob(job,deps(job))).kind).toBe("running");
    completed=true;
    expect(await pollComfyJob(job,deps(job))).toMatchObject({kind:"candidate",nativeId:native,candidate:{sha256:sha256(mp4),mimeType:"video/mp4",probe:{kind:"video"}}});
    expect((await pollComfyJob(job,deps(job))).kind).toBe("closed");
    expect(calls.filter(x=>x==="POST /prompt")).toHaveLength(1);
  },20_000);
  it("current official V3 SaveVideo dynamic combo and new LoadVideo COMBO schema are validated, not guessed",async()=>{
    const graph=graphVideo();
    delete graph["14"]!.inputs.codec;
    graph["14"]!.inputs["format.codec"]="h264";
    graph["14"]!.inputs["format.codec.encoding"]="auto";
    objects.LoadVideo!.input.required!.file=["COMBO",{options:[]}];
    const encoding=["COMFY_DYNAMICCOMBO_V3",{options:[{key:"auto",inputs:{required:{}}}]}];
    objects.SaveVideo=meta(moduleVideo,{video:["VIDEO"],filename_prefix:["STRING"],format:["COMFY_DYNAMICCOMBO_V3",{options:[
      {key:"mp4",inputs:{required:{codec:["COMFY_DYNAMICCOMBO_V3",{options:[{key:"h264",inputs:{required:{},optional:{encoding}}}]}]}}},
    ]}]},["VIDEO"],{},true);
    const job=prepareComfyJob(instance,target,"v3-api",graph,bindings(),"14");
    expect(validateComfyWorkflow(job,objects)["14"]!.inputs["format.codec"]).toBe("h264");
    expect((await submitComfyJob(job,deps(job))).kind).toBe("pending");
    expect(submitted!["14"]!.inputs["format.codec.encoding"]).toBe("auto");
  });
  it("text-image workflow returns actual PNG candidate and never claims model output quality",async()=>{
    const job=prepareComfyJob(instance,target,"img",graphImage(),[],"7");
    await submitComfyJob(job,deps(job));completed=true;
    expect(await pollComfyJob(job,deps(job))).toMatchObject({kind:"candidate",candidate:{sha256:sha256(png),mimeType:"image/png",probe:{kind:"image"}}});
    expect(calls.filter(x=>x==="POST /upload/image")).toHaveLength(0);
  });
  it("corrupt uploaded bytes or stale basis prevents any prompt",async()=>{
    const job=videoJob();corruptUpload=true;
    expect((await submitComfyJob(job,deps(job))).kind).toBe("failed");
    expect(calls).not.toContain("POST /prompt");
    const changed=videoJob("changed");
    await expect(submitComfyJob(changed,deps(changed,{currentBasis:()=>false}))).rejects.toThrow("素材");
  });
  it("lost POST acknowledgement uses planned native ID read-only, never duplicate job",async()=>{
    const job=videoJob();loseResponse=true;
    expect((await submitComfyJob(job,deps(job))).kind).toBe("unknown");
    expect(ledger.find(job.id)).toMatchObject({state:"unknown",planned_id:native,native_id:null});
    expect((await pollComfyJob(job,deps(job))).kind).toBe("running");
    expect(ledger.find(job.id)?.native_id).toBe(native);
    await expect(submitComfyJob(job,deps(job))).rejects.toThrow("重复");
    expect(calls.filter(x=>x==="POST /prompt")).toHaveLength(1);
  });
  it("rejects malicious output reference and altered history graph before output GET",async()=>{
    const job=videoJob();await submitComfyJob(job,deps(job));completed=true;
    const downloads=()=>calls.filter(x=>x==="GET /view").length;
    const before=downloads();wrongPath=true;
    expect((await pollComfyJob(job,deps(job))).kind).toBe("unknown");expect(downloads()).toBe(before);
    wrongPath=false;alterHistory=true;
    expect((await pollComfyJob(job,deps(job))).kind).toBe("unknown");expect(downloads()).toBe(before);
    alterHistory=false;
    expect(await pollComfyJob(job,deps(job,{currentTarget:()=>({...target,revision:"new"})}))).toMatchObject({kind:"stale"});
  });
  it("targeted cancel uses owned native ID, requires explicit history for confirmed cancellation",async()=>{
    const job=videoJob();await submitComfyJob(job,deps(job));
    expect((await cancelComfyJob(job,deps(job))).kind).toBe("cancel-requested");
    expect(calls).toContain(`POST /api/jobs/${native}/cancel`);
    expect(calls).not.toContain("POST /interrupt");
    expect((await pollComfyJob(job,deps(job))).kind).toBe("cancelled");
    expect(ledger.find(job.id)?.state).toBe("cancelled");
  });
});


describe("production Comfy shot bridge on actual loopback server and SQLite",()=>{
 it("computes the minimum native length for common exact-second edit frame counts",()=>{
  for(const rate of [24,25,30])for(const seconds of [4,8]){
   const frames=rate*seconds;expect(vaceTailHoldFrames(frames)).toBe(1);
  }
  expect([1,2,3,4,5].map(vaceTailHoldFrames)).toEqual([0,3,2,1,0]);
 });
 it("planned blocking: changed same-scene reference refuses a prepared guide and adoption; retains a late synthetic return as historical",async()=>{
  const project=join(dir,"planned");
  const empty:TimelineDocument={version:1,width:64,height:64,frameRate:{num:24,den:1},tracks:[]};
  let repo=createProject(project,{title:"planned",scriptText:"演员走动。",timeline:empty,episodes:[{id:"e",title:"集"}]});
  const edit=(command:ProjectCommand<TimelineDocument>)=>repo.execute({expectedRevision:repo.snapshot().revision,operationId:crypto.randomUUID(),command});
  async function register(path:string){const asset=await importMedia(path,project,tools);edit({type:"addAsset",asset});return asset;}
  try{
   const file=join(dir,"planned-source.mp4"),returnedPath=join(dir,"planned-return.mp4");
   generate(["-f","lavfi","-i","testsrc2=s=64x64:r=24","-frames:v","96","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",file]);
   generate(["-f","lavfi","-i","color=blue:s=64x64:r=24","-frames:v","97","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",returnedPath]);
   mp4=readFileSync(returnedPath);
   const asset=await register(file),ref=await register(join(dir,"ref.png")),scriptRevision=repo.snapshot().film.scriptRevision;
   edit({type:"setFilmOutline",outline:{id:"o",scriptRevision,scenes:[{id:"s",episodeId:"e",title:"室内"}],entities:[{id:"actor",kind:"character",name:"演员"}],
    beats:[{id:"b",sceneId:"s",kind:"action",text:"演员走动。",sourceStart:0,sourceEnd:5,characterIds:["actor"]}]}});
   edit({type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots:[{id:"shot",sceneId:"s",title:"动作",beatIds:["b"],lines:[],durationTick:960000,referenceEntityIds:["actor"]}]}});
   edit({type:"adoptDirectorProposal",proposalId:"p"});
   for(const [id,role] of [["reference","primary"],["face","face"]])edit({type:"addAssetCandidate",candidate:{id:id!,role:role!,entityId:"actor",assetId:ref.id,scriptRevision,outlineId:"o"}});
   edit({type:"adoptAssetCandidate",candidateId:"reference"});
   const stage=createStageProposal(stagePlanningContext(repo.snapshot(),"s"),()=>crypto.randomUUID());
   edit({type:"setSceneStage",stage,planReviewed:true});
   const take={id:"manual",shotId:"shot",assetId:asset.id,scriptRevision,outlineId:"o",proposalId:"p",referenceCandidateIds:["reference"],sourceInTick:0,sourceOutTick:960000};
   edit({type:"addShotTake",take});
   const timeline:TimelineDocument={...empty,tracks:[{id:"v",kind:"video",clips:[{id:"clip",shotId:"shot",takeId:"manual",assetId:asset.id,sourceInTick:0,sourceOutTick:960000,timelineStartTick:0}]}]};
   edit({type:"adoptShotTake",takeId:"manual",timeline});
   edit({type:"setStageBinding",binding:plannedStageBinding(repo.snapshot(),stage,"clip")});
   const graph=graphVideo();graph["9"]!.inputs.length=97;
   const input={shotId:"shot",referenceSlots:[{candidateId:"reference",nodeId:"8"}],workflow:graph,outputNodeId:"14",guide:{nodeId:"6",range:{startFrame:0,endFrame:96},width:64,height:64}};
   const dep=(id:string):ShotComfyDependencies=>({ledger,currentInstance:()=>instance,mediaTools:tools,timeoutMs:3000,approvedJobId:id});
   const first=await prepareShotComfy(repo,instance,input,tools);
   expect((await dispatchShotComfy(repo,first,dep(first.id))).kind).toBe("pending");
   completed=true;expect((await recoverShotComfy(repo,first.id,dep(first.id))).kind).toBe("candidate");
   const accepted=repo.snapshot().production.takes.find(t=>t.id!=="manual")!;
   completed=false;const second=await prepareShotComfy(repo,instance,input,tools);
   const callsBefore=calls.slice(),beforeFace=repo.snapshot();
   // Adding a selected face slot changes the approved spatial/identity scope, even
   // though the already uploaded primary slot and actual stage/video bytes stay identical.
   edit({type:"adoptAssetCandidate",candidateId:"face"});
   expect(repo.snapshot().film.adoptions.map(a=>a.candidateId)).toEqual(["reference","face"]);
   const changed=repo.snapshot();
   await expect(prepareShotComfy(repo,instance,input,tools)).rejects.toThrow(/调度依据已变化/);
   await expect(dispatchShotComfy(repo,second,dep(second.id))).rejects.toThrow(/批准/);
   expect(calls).toEqual(callsBefore);expect(ledger.find(second.id)).toBeUndefined();
   expect(()=>edit({type:"adoptShotTake",takeId:accepted.id})).toThrow(/调度依据已变化/);
   expect(repo.snapshot()).toEqual(changed);expect(changed.stage).toEqual(beforeFace.stage);
   repo.undo(changed.revision,crypto.randomUUID());
   expect((await dispatchShotComfy(repo,second,dep(second.id))).kind).toBe("pending");
   edit({type:"adoptAssetCandidate",candidateId:"face"});completed=true;
   repo.close();repo=openProject(project);ledger.close();ledger=new ComfyLedger(join(dir,"jobs.sqlite"));
   expect((await recoverShotComfy(repo,second.id,dep(second.id))).kind).toBe("stale");
   expect(repo.snapshot().production.takes.find(t=>t.staleReason)).toBeTruthy();
   expect(repo.snapshot().timeline).toEqual(timeline);expect(repo.snapshot().production.takeSelections[0]?.takeId).toBe("manual");
   expect(calls.filter(c=>c==="POST /prompt")).toHaveLength(2);
   expect(()=>edit({type:"adoptShotTake",takeId:accepted.id})).toThrow(/调度依据已变化/);
  }finally{repo.close();}
 },90000);
 it.each([25,96,192])("renders %i approved edit frames; preserves complete generated receipt and excludes extra tail; durable recovery, stale and cancellation",async(editFrames)=>{
  const project=join(dir,"project");
  const empty:TimelineDocument={version:1,width:64,height:64,frameRate:{num:24,den:1},tracks:[]};
  let repo=createProject(project,{title:"fixture",scriptText:"演员走动。",timeline:empty,episodes:[{id:"e",title:"第一集"}]});
  function edit(command:ProjectCommand<TimelineDocument>){return repo.execute({expectedRevision:repo.snapshot().revision,operationId:"op:"+crypto.randomUUID(),command});}
  async function register(path:string){
    const {id,kind,name,relativePath,sha256,byteLength,durationTick}=await importMedia(path,project,tools);
    const asset={id,kind,name,relativePath,sha256,byteLength,durationTick};edit({type:"addAsset",asset});return asset;
  }
  try{
   const generatedFrames=editFrames+vaceTailHoldFrames(editFrames);
   const graph=()=>{const g=graphVideo();g["9"]!.inputs.length=generatedFrames;return g;};
   if(editFrames!==25)generate(["-f","lavfi","-i","testsrc2=s=64x64:r=24",...(editFrames===192?["-f","lavfi","-i","sine=frequency=333:sample_rate=48000:duration=8","-c:a","aac"]:[]),"-frames:v",String(editFrames),"-c:v","libx264","-threads","1","-pix_fmt","yuv420p",join(dir,"edit-only.mp4")]);
   const picture=await register(join(dir,editFrames!==25?"edit-only.mp4":"control.mp4")),ref=await register(join(dir,"ref.png"));
   const scriptRevision=repo.snapshot().film.scriptRevision;
   const duration=picture.durationTick,frames=duration/10000;
   edit({type:"setFilmOutline",outline:{id:"o",scriptRevision,scenes:[{id:"s",episodeId:"e",title:"室内"}],entities:[{id:"actor",kind:"character",name:"演员"}],
     beats:[{id:"b",sceneId:"s",kind:"action",text:"演员走动。",sourceStart:0,sourceEnd:5,characterIds:["actor"]}]}});
   edit({type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots:[{id:"shot",sceneId:"s",title:"走动",beatIds:["b"],lines:[],durationTick:duration,referenceEntityIds:["actor"]}]}});
   edit({type:"adoptDirectorProposal",proposalId:"p"});
   edit({type:"addAssetCandidate",candidate:{id:"reference",entityId:"actor",role:"primary",assetId:ref.id,scriptRevision,outlineId:"o"}});
   edit({type:"adoptAssetCandidate",candidateId:"reference"});
   const take={id:"manual",shotId:"shot",assetId:picture.id,scriptRevision,outlineId:"o",proposalId:"p",referenceCandidateIds:["reference"],sourceInTick:0,sourceOutTick:duration};
   edit({type:"addShotTake",take});
   generate(["-f","lavfi","-i","color=c=green:s=64x64:r=24:d=1","-f","lavfi","-i","sine=frequency=790:sample_rate=48000:duration=1","-c:a","aac","-c:v","libx264","-threads","1",join(dir,"neighbor.mp4")]);
   generate(["-f","lavfi","-i","sine=frequency=431:sample_rate=48000:duration=1","-c:a","pcm_s16le",join(dir,"tone.wav")]);
   const neighbor=await register(join(dir,"neighbor.mp4")),sound=await register(join(dir,"tone.wav"));
   const timeline:TimelineDocument={...empty,audioMode:"mixed",tracks:[{id:"v",kind:"video",clips:[
    {id:"clip",shotId:"shot",takeId:"manual",assetId:picture.id,sourceInTick:0,sourceOutTick:duration,timelineStartTick:0,audio:{participation:editFrames===192?"native-mix":"mute",gain:.25}},
    {id:"neighbor",assetId:neighbor.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:duration,audio:{participation:"native-mix",gain:.5}}]},
    {id:"sound",kind:"audio",clips:[{id:"seam-tone",assetId:sound.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:duration-120000,audioRole:"sfx",gain:.7,pan:.3}]}]};
   edit({type:"adoptShotTake",takeId:"manual",timeline});
   const stage:SceneStage={sceneId:"s",durationTick:duration,
     objects:[{id:"actor-model",entityId:"actor",shape:"capsule",size:[.6,1.8,.6],keyframes:[{tick:0,position:[-1,.9,0],rotation:[0,0,0]},{tick:duration,position:[1,.9,0],rotation:[0,0,0]}]}],
     cameras:[{id:"cam",name:"cam",fov:50,keyframes:[{tick:0,position:[0,3,8],target:[0,.8,0]}]}],landmarks:[]};
   edit({type:"setSceneStage",stage,bindings:[{clipId:"clip",shotId:"shot",assetId:picture.id,sceneId:"s",cameraId:"cam",sourceInTick:0,sourceOutTick:duration,performanceInTick:0,performanceOutTick:duration}]});
   const input={shotId:"shot",referenceSlots:[{candidateId:"reference",nodeId:"8"}],workflow:graph(),outputNodeId:"14",guide:{nodeId:"6",range:{startFrame:0,endFrame:frames},width:64,height:64}};
   const invalid=graphVideo();invalid["9"]!.inputs.length=21;
   const assetCount=repo.snapshot().assets.length;
   await expect(prepareShotComfy(repo,instance,{...input,workflow:invalid},{...tools,ffmpegPath:join(dir,"never-invoked-ffmpeg")})).rejects.toThrow("已批准编辑区间");
   if(editFrames!==25){
    const exact=graphVideo();exact["9"]!.inputs.length=editFrames;
    await expect(prepareShotComfy(repo,instance,{...input,workflow:exact},{...tools,ffmpegPath:join(dir,"never-invoked-ffmpeg")})).rejects.toThrow(`需 ${generatedFrames} 帧`);
   }
   expect(repo.snapshot().assets).toHaveLength(assetCount);expect(calls).toEqual([]);
   const job=await prepareShotComfy(repo,instance,input,tools);
   const dep=():ShotComfyDependencies=>({ledger,currentInstance:()=>instance,mediaTools:tools,timeoutMs:3000,approvedJobId:job.id});
   await expect(dispatchShotComfy(repo,job,{...dep(),approvedJobId:null})).rejects.toThrow("批准");expect(calls).toEqual([]);
   expect((await dispatchShotComfy(repo,job,dep())).kind).toBe("pending");
   const guide=job.bindings.find(b=>b.role==="control-video")!;
   expect(received.get(String(submitted!["6"]!.inputs.file))).toEqual(readFileSync(repo.resolveAssetPath(guide.assetId)));
   expect(received.get(String(submitted!["8"]!.inputs.image))).toEqual(png);
   expect(guide.sha256).not.toBe(picture.sha256);expect(calls.filter(c=>c==="POST /prompt")).toHaveLength(1);
   expect((await probeMedia(repo.resolveAssetPath(guide.assetId),tools)).video).toMatchObject({frameCount:generatedFrames,frameRate:{num:24,den:1}});
   // A one-frame-too-long actual return was previously inside the duration tolerance.
   generate(["-f","lavfi","-i","color=c=green:s=64x64:r=24","-frames:v",String(generatedFrames+1),"-c:v","libx264","-threads","1","-pix_fmt","yuv420p",join(dir,"wrong-return.mp4")]);
   mp4=readFileSync(join(dir,"wrong-return.mp4"));completed=true;
   expect((await recoverShotComfy(repo,job.id,dep())).kind).toBe("unknown");
   expect(ledger.find(job.id)?.state).toBe("accepted");expect(repo.snapshot().production.takes).toHaveLength(1);
   if(editFrames===96){
    // An edit-only receipt, a wrong rate, and a nonzero origin must each remain recoverable, never a take.
    for(const [label,rate,count,delay] of [["missing-tail",24,editFrames,false],["rate",25,generatedFrames,false],["origin",24,generatedFrames,true]] as const){
     const p=join(dir,label+".mp4");
     generate(["-f","lavfi","-i",`color=c=blue:s=64x64:r=${rate}`,...(delay?["-output_ts_offset","1"]:[]),"-frames:v",String(count),"-c:v","libx264","-threads","1","-pix_fmt","yuv420p","-video_track_timescale","240000",p]);
     const actual=(await probeMedia(p,tools)).video!;expect(actual.frameCount).toBe(count);expect(actual.frameRate.num).toBe(rate);expect(actual.startTick!==0).toBe(delay);
     mp4=readFileSync(p);expect((await recoverShotComfy(repo,job.id,dep())).kind).toBe("unknown");expect(repo.snapshot().production.takes).toHaveLength(1);
    }
   }
   // Distinct actual output MP4, intentionally block first import at the content-addressed destination.
   generate(["-f","lavfi","-i","color=c=blue:s=64x64:r=24","-vf",`drawbox=x=0:y=0:w=iw:h=ih:color=magenta:t=fill:enable=gte(n\\,${editFrames})`,"-frames:v",String(generatedFrames),"-c:v","libx264","-threads","1","-pix_fmt","yuv420p",join(dir,"return.mp4")]);
   mp4=readFileSync(join(dir,"return.mp4"));
   const dest=join(project,"media",sha256(mp4)+".media");writeFileSync(dest,"conflicting fixture");
   completed=true;
   expect((await recoverShotComfy(repo,job.id,dep())).kind).toBe("unknown");
   expect(ledger.find(job.id)?.state).toBe("accepted");expect(repo.snapshot().production.takes).toHaveLength(1);
   rmSync(dest);repo.close();repo=openProject(project);ledger.close();ledger=new ComfyLedger(join(dir,"jobs.sqlite"));
   const result=await recoverShotComfy(repo,job.id,dep());expect(result.kind).toBe("candidate");
   expect(repo.snapshot().production.takes).toHaveLength(2);
   const returned=repo.snapshot().production.takes.find(t=>t.id!=="manual")!;
   expect(returned.stageGuide).toBeDefined();expect(readFileSync(repo.resolveAssetPath(returned.assetId))).toEqual(mp4);
   expect(returned.sourceOutTick).toBe(duration);
   expect(repo.snapshot().assets.find(a=>a.id===returned.assetId)?.durationTick).toBe(generatedFrames*10000);
   expect(returned.stageGuide?.options.tailHoldFrames??0).toBe(generatedFrames-editFrames);
   expect(returned.stageGuide?.range).toEqual({startFrame:0,endFrame:editFrames});
   expect(repo.snapshot().timeline).toEqual(timeline);
   expect(repo.snapshot().production.takeSelections[0]?.takeId).toBe("manual");
   expect((await recoverShotComfy(repo,job.id,dep())).kind).toBe("closed");expect(calls.filter(c=>c==="POST /prompt")).toHaveLength(1);
   if(editFrames!==25)await verifyAdoption(project,dir,timeline,returned,editFrames,editFrames===192);
   completed=false;
   const another=await prepareShotComfy(repo,instance,input,tools);
   const next=():ShotComfyDependencies=>({...dep(),approvedJobId:another.id});
   expect((await dispatchShotComfy(repo,another,next())).kind).toBe("pending");
   edit({type:"setSceneStage",stage:{...stage,cameras:[{...stage.cameras[0]!,fov:55}]}});
   expect(()=>edit({type:"adoptShotTake",takeId:returned.id})).toThrow("舞台指导依据");
   completed=true;
   expect((await recoverShotComfy(repo,another.id,next())).kind).toBe("stale");
   const stale=repo.snapshot().production.takes.find(t=>t.staleReason)!;expect(stale).toBeDefined();
   expect(()=>edit({type:"adoptShotTake",takeId:stale.id})).toThrow("过期");
   expect(repo.snapshot().production.takeSelections[0]?.takeId).toBe("manual");
   completed=false;
   const third=await prepareShotComfy(repo,instance,input,tools);
   const thirdDep=():ShotComfyDependencies=>({...dep(),approvedJobId:third.id});
   expect((await dispatchShotComfy(repo,third,thirdDep())).kind).toBe("pending");
   expect((await cancelShotComfy(repo,third.id,thirdDep())).kind).toBe("cancel-requested");
   expect((await recoverShotComfy(repo,third.id,thirdDep())).kind).toBe("cancelled");
   expect(repo.snapshot().production.jobs.find(j=>j.providerReceiptId===third.id)?.status).toBe("cancelled");
   expect(calls.filter(c=>c==="POST /prompt")).toHaveLength(3);
   expect(calls.filter(c=>c.includes("/cancel"))).toEqual(["POST /api/jobs/"+native+"/cancel"]);
   expect(calls.some(c=>c.includes("/interrupt"))).toBe(false);
   expect(repo.snapshot().timeline).toEqual(timeline);
   // Exercise the actual desktop worker controller request boundary, not a provider-only call.
   completed=false;cancelled=false;
   const workflowPath=join(dir,"approved-workflow.json");writeFileSync(workflowPath,JSON.stringify(graph()));
   const appLedgerPath=join(dir,"app-comfy.sqlite");let controller=new WorkerComfy(appLedgerPath);
   const identity=()=>({projectId:repo.snapshot().project.id,revision:repo.snapshot().revision});
   if(editFrames===96){
    const cropped=graph();cropped["9"]!.inputs.width=128;
    const cropPath=join(dir,"crop-workflow.json");writeFileSync(cropPath,JSON.stringify(cropped));
    const selected=await controller.execute({kind:"comfyChooseWorkflow",...identity(),path:cropPath},repo,tools);
    if(selected.kind!=="comfyWorkflow")throw Error("fixture");
    const beforeCrop=repo.snapshot(),beforeCalls=calls.length;
    await expect(controller.execute({kind:"comfyPrepare",...identity(),ticket:selected.workflow.ticket,origin:instance.origin,shotId:"shot",referenceSlots:[{candidateId:"reference",nodeId:"8"}]},repo,
      {...tools,ffmpegPath:join(dir,"never-invoked-ffmpeg")})).rejects.toThrow("画幅");
    expect(repo.snapshot()).toEqual(beforeCrop);expect(calls).toHaveLength(beforeCalls);
   }
   const chosen=await controller.execute({kind:"comfyChooseWorkflow",...identity(),path:workflowPath},repo,tools);
   expect(chosen.kind).toBe("comfyWorkflow");if(chosen.kind!=="comfyWorkflow")throw Error("fixture");
   expect(chosen.workflow).toMatchObject({referenceNodes:["8"],controlNode:"6",outputNode:"14"});
   const beforeReview=calls.filter(c=>c==="POST /prompt").length;
   await expect(controller.execute({kind:"comfyPrepare",...identity(),ticket:chosen.workflow.ticket,origin:"http://example.invalid:8188",shotId:"shot",referenceSlots:[{candidateId:"reference",nodeId:"8"}]},repo,tools)).rejects.toThrow("回环");
   const reviewed=await controller.execute({kind:"comfyPrepare",...identity(),ticket:chosen.workflow.ticket,origin:instance.origin,shotId:"shot",referenceSlots:[{candidateId:"reference",nodeId:"8"}]},repo,tools);
   expect(reviewed.kind).toBe("comfyPrepared");if(reviewed.kind!=="comfyPrepared")throw Error("fixture");
   expect(reviewed.review.status).toBe("metadata-only");expect(reviewed.review.bindings.map(b=>b.role)).toEqual(["reference-image","control-video"]);
   expect(reviewed.review.guide).toMatchObject({startFrame:0,endFrame:editFrames,generationFrames:generatedFrames,tailHoldFrames:generatedFrames-editFrames});
   expect(reviewed.review.durationTick).toBe(duration);
   expect(calls.filter(c=>c==="POST /prompt")).toHaveLength(beforeReview);
   await expect(controller.execute({kind:"comfyDispatch",...identity(),requestId:"wrong"},repo,tools)).rejects.toThrow("审查");
   const accepted=await controller.execute({kind:"comfyDispatch",...identity(),requestId:reviewed.review.requestId},repo,tools);
   expect(accepted.kind).toBe("comfyJobs");if(accepted.kind!=="comfyJobs")throw Error("fixture");
   const appJob=accepted.jobs.find(j=>j.requestId===reviewed.review.requestId)!;
   expect(appJob).toMatchObject({state:"accepted",origin:instance.origin,nativeId:native});
   expect(calls.filter(c=>c==="POST /prompt")).toHaveLength(beforeReview+1);
   controller=new WorkerComfy(appLedgerPath);repo.close();repo=openProject(project);
   const list=await controller.execute({kind:"comfyList",...identity(),shotId:"shot"},repo,tools);
   expect(list.kind).toBe("comfyJobs");if(list.kind!=="comfyJobs")throw Error("fixture");
   expect(list.jobs).toContainEqual(appJob);
   const beforeForeign=calls.length;
   await expect(controller.execute({kind:"comfyPoll",...identity(),requestId:appJob.requestId,origin:"http://127.0.0.1:1"},repo,tools)).rejects.toThrow("当前工程或批准");
   expect(calls).toHaveLength(beforeForeign);
   completed=true;
   const appResult=await controller.execute({kind:"comfyPoll",...identity(),requestId:appJob.requestId,origin:instance.origin},repo,tools);
   expect(appResult.kind).toBe("comfyJobs");if(appResult.kind!=="comfyJobs")throw Error("fixture");
   expect(appResult.jobs[0]).toMatchObject({state:"candidate",projectStatus:"succeeded"});
   expect(calls.filter(c=>c==="POST /prompt")).toHaveLength(beforeReview+1);
   expect(repo.snapshot().production.takeSelections[0]?.takeId).toBe("manual");
  }finally{repo.close();}
 },60000);
});
