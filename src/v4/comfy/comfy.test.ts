import { createServer,type IncomingMessage,type Server,type ServerResponse } from "node:http";
import { spawnSync } from "node:child_process";
import { mkdtempSync,readFileSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,beforeEach,describe,expect,it } from "vitest";
import { inspectComfy,prepareComfyJob,validateComfyWorkflow,ComfyLedger,submitComfyJob,pollComfyJob,cancelComfyJob,
  type ComfyJobDependencies,type PreparedComfyJob,type ComfyWorkflow,type ComfyBinding,type TrustedComfyInstance,type ComfyObjectInfo } from "./index";
import { sha256 } from "./workflow";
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
    length:["INT",{min:1,max:120}],batch_size:["INT",{min:1,max:4}],strength:["FLOAT",{min:0,max:1000}]},["CONDITIONING","CONDITIONING","LATENT","INT"],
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
  generate(["-f","lavfi","-i","testsrc2=s=64x64:r=24:d=1.0833333","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",join(dir,"control.mp4")]);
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
