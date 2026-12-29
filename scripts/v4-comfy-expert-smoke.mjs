// Standalone CI Electron test: only local native chooser/confirmation are simulated.
// Renderer, IPC, utility worker, SQLite, FFmpeg decoding and TCP loopback are real.
// Model node metadata/protocol and returned synthetic video are fixtures, not a GPU run.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {spawnSync} from "node:child_process";
import {mkdtemp,mkdir,writeFile,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {_electron as electron} from "playwright-core";
const root=await mkdtemp(join(tmpdir(),"aivora-comfy-expert-"));
const evidence=resolve("artifacts/v4-smoke/comfy-expert");
await mkdir(evidence,{recursive:true});
const ffmpeg=process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobe=process.env.AIVORA_V4_FFPROBE||"ffprobe";
const fixture=join(root,"return.mp4"),workflowPath=join(root,"workflow.json");
const moduleCore="nodes",moduleVideo="comfy_extras.nodes_video",moduleWan="comfy_extras.nodes_wan";
const meta=(python_module,required,output,optional={},output_node=false)=>({python_module,input:{required,optional},output,output_node});
const metadata={
 UNETLoader:meta(moduleCore,{unet_name:[["wan-fixture.safetensors"]],weight_dtype:[["default"]]},["MODEL"]),
 CLIPLoader:meta(moduleCore,{clip_name:[["clip-fixture.safetensors"]],type:[["wan"]],device:[["default"]]},["CLIP"]),
 VAELoader:meta(moduleCore,{vae_name:[["vae-fixture.safetensors"]]},["VAE"]),
 CLIPTextEncode:meta(moduleCore,{clip:["CLIP"],text:["STRING"]},["CONDITIONING"]),
 WanVaceToVideo:meta(moduleWan,{positive:["CONDITIONING"],negative:["CONDITIONING"],vae:["VAE"],width:["INT"],height:["INT"],length:["INT"],batch_size:["INT"],strength:["FLOAT"]},["CONDITIONING","CONDITIONING","LATENT","INT"]),
 KSampler:meta(moduleCore,{model:["MODEL"],positive:["CONDITIONING"],negative:["CONDITIONING"],latent_image:["LATENT"],seed:["INT"],steps:["INT"],cfg:["FLOAT"],sampler_name:[["euler"]],scheduler:[["normal"]],denoise:["FLOAT"]},["LATENT"]),
 VAEDecode:meta(moduleCore,{samples:["LATENT"],vae:["VAE"]},["IMAGE"]),
 CreateVideo:meta(moduleVideo,{images:["IMAGE"],fps:["FLOAT"]},["VIDEO"]),
 SaveVideo:meta(moduleVideo,{video:["VIDEO"],filename_prefix:["STRING"],format:[["mp4"]],codec:[["h264"]]},["VIDEO"],{},true),
};
const workflow={
 "1":{class_type:"UNETLoader",inputs:{unet_name:"wan-fixture.safetensors",weight_dtype:"default"}},
 "2":{class_type:"CLIPLoader",inputs:{clip_name:"clip-fixture.safetensors",type:"wan",device:"default"}},
 "3":{class_type:"VAELoader",inputs:{vae_name:"vae-fixture.safetensors"}},
 "4":{class_type:"CLIPTextEncode",inputs:{clip:["2",0],text:"原创新人物走动"}},
 "5":{class_type:"CLIPTextEncode",inputs:{clip:["2",0],text:""}},
 "6":{class_type:"WanVaceToVideo",inputs:{positive:["4",0],negative:["5",0],vae:["3",0],width:64,height:64,length:61,batch_size:1,strength:1}},
 "7":{class_type:"KSampler",inputs:{model:["1",0],positive:["6",0],negative:["6",1],latent_image:["6",2],seed:1,steps:2,cfg:3,sampler_name:"euler",scheduler:"normal",denoise:1}},
 "8":{class_type:"VAEDecode",inputs:{samples:["7",0],vae:["3",0]}},
 "9":{class_type:"CreateVideo",inputs:{images:["8",0],fps:30}},
 "10":{class_type:"SaveVideo",inputs:{video:["9",0],filename_prefix:"fixture",format:"mp4",codec:"h264"}},
};
let app,server,native,submitted,bytes;const calls=[];
const json=(res,value)=>{res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify(value));};
async function route(req,res){
 const url=new URL(req.url,"http://127.0.0.1");calls.push(req.method+" "+url.pathname);
 if(url.pathname==="/system_stats")return json(res,{system:{comfyui_version:"isolated-synthetic"},devices:[{name:"synthetic device",type:"cpu",vram_total:0,vram_free:0}]});
 if(url.pathname==="/object_info")return json(res,metadata);
 if(req.method==="POST"&&url.pathname==="/prompt"){
  const chunks=[];for await(const chunk of req)chunks.push(chunk);
  const body=JSON.parse(Buffer.concat(chunks).toString());native=body.prompt_id;submitted=body.prompt;
  return json(res,{prompt_id:native,node_errors:{}});
 }
 if(url.pathname==="/history/"+native){
  return json(res,{[native]:{prompt:[1,native,submitted,{},[]],status:{status_str:"success",completed:true},outputs:{"10":{images:[{filename:submitted["10"].inputs.filename_prefix+"_00001_.mp4",type:"output",subfolder:""}]}}}});
 }
 if(url.pathname==="/view"&&url.searchParams.get("type")==="output"){assert.equal(url.searchParams.get("filename"),submitted["10"].inputs.filename_prefix+"_00001_.mp4");return res.end(bytes);}
 res.writeHead(404);res.end();
}
try{
 const encoded=spawnSync(ffmpeg,["-v","error","-f","lavfi","-i","testsrc2=s=64x64:r=30:d=2","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",fixture],{encoding:"utf8",windowsHide:true});
 assert.equal(encoded.status,0,encoded.stderr);bytes=await readFile(fixture);await writeFile(workflowPath,JSON.stringify(workflow));
 server=createServer((req,res)=>{void route(req,res).catch(()=>{res.destroy();});});
 await new Promise((ok,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",ok);});
 const origin="http://127.0.0.1:"+server.address().port;
 app=await electron.launch({args:[resolve("out-v4/main/index.js")],env:{...process.env,AIVORA_V4_USER_DATA:join(root,"profile"),AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe},timeout:60000});
 await app.evaluate(({dialog},path)=>{
  dialog.showOpenDialog=async(_win,options)=>{if(options.title!=="选择可信本机的 ComfyUI API 工作流")throw Error("Unexpected chooser");return {canceled:false,filePaths:[path]};};
  let dispatchApproval=0;
  dialog.showMessageBox=async(_win,options)=>{
   if(options.title==="审查本地 ComfyUI"||options.title==="查询原本机任务")return {response:1,checkboxChecked:false};
   if(options.title==="批准实际本地生成")return {response:++dispatchApproval===1?0:1,checkboxChecked:false};
   throw Error("Unexpected native confirmation");
  };
 },workflowPath);
 const page=await app.firstWindow();page.setDefaultTimeout(60000);
 const snapshot=()=>page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}));
 await page.getByRole("button",{name:"创建空工程"}).click();
 await page.getByRole("textbox",{name:"剧本原文"}).waitFor();
 const source="演员走动。";
 await page.getByRole("textbox",{name:"剧本原文"}).fill(source);await page.getByRole("button",{name:"保存剧本",exact:true}).click();
 await page.getByRole("status").filter({hasText:"保存剧本完成"}).waitFor();
 // Seed only the deterministic project state via actual IPC; expert workflow actions below are real UI.
 async function edit(command){
  const state=await snapshot();assert.equal(state.kind,"project");
  const response=await page.evaluate(req=>window.aivoraV4.request(req),{kind:"edit",projectId:state.snapshot.project.id,revision:state.snapshot.revision,operationId:randomUUID(),edit:command});
  assert.equal(response.kind,"project");return response.snapshot;
 }
 let p=(await snapshot()).snapshot;
 await edit({type:"setFilmOutline",outline:{id:"outline",scriptRevision:p.film.scriptRevision,scenes:[{id:"scene",episodeId:p.episodes[0].id,title:"室内"}],entities:[{id:"actor",kind:"character",name:"演员"}],beats:[{id:"beat",sceneId:"scene",kind:"action",text:source,sourceStart:0,sourceEnd:source.length,characterIds:["actor"]}]}});
 p=await edit({type:"proposeDirector"});const proposal=p.film.proposals.at(-1);
 assert.equal(proposal.shots[0].durationTick,480000);
 await edit({type:"adoptDirectorProposal",proposalId:proposal.id});
 await page.getByRole("button",{name:"重新打开"}).click();await page.getByRole("status").filter({hasText:"恢复工程完成"}).waitFor();
 await page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:/分镜/}).click();
 const shot=page.locator(".shot-groups .shot-card").first();await shot.getByText("视频候选 0 · 未锁定",{exact:true}).click();
 await shot.getByText("本机 ComfyUI 生成（高级，可选）",{exact:true}).click();
 await shot.getByRole("textbox",{name:"镜头 ComfyUI 回环地址"}).fill(origin);
 await shot.getByRole("button",{name:"选择 API 工作流 JSON"}).click();
 await shot.getByText(/workflow.json · 输出节点/).waitFor();
 await shot.getByRole("button",{name:"审查请求及本机节点"}).click();await shot.getByText("准备完成 · 尚未派发",{exact:true}).waitFor();
 assert.equal(calls.filter(c=>c==="POST /prompt").length,0);
 await shot.getByRole("button",{name:"批准并提交本地任务"}).click();
 await shot.getByRole("status").filter({hasText:"已取消；未批准派发"}).waitFor();
 assert.equal(calls.filter(c=>c==="POST /prompt").length,0);
 await shot.getByRole("button",{name:"批准并提交本地任务"}).click();
 await shot.getByRole("status").filter({hasText:"本地任务：pending"}).waitFor();
 await shot.getByText(/本地 running \/ accepted/).waitFor();
 assert.equal(calls.filter(c=>c==="POST /prompt").length,1);
 await shot.getByRole("button",{name:"查询／恢复本任务"}).click();
 await shot.getByText(/本地 succeeded \/ candidate/).waitFor();
 const final=await snapshot();assert.equal(final.kind,"project");
 assert.equal(final.snapshot.production.takes.length,1);
 assert.equal(final.snapshot.production.takeSelections.some(s=>s.takeId),false);
 const asset=final.snapshot.assets.find(a=>a.id===final.snapshot.production.takes[0].assetId);
 assert.ok(asset);assert.equal(asset.sha256,createHash("sha256").update(bytes).digest("hex"));
 assert.deepEqual(await readFile(join(final.directory,asset.relativePath)),bytes);
 assert.equal(calls.filter(c=>c==="POST /prompt").length,1);
 await shot.screenshot({path:join(evidence,"local-candidate.png")});
 await writeFile(join(evidence,"evidence.json"),JSON.stringify({fixture:"synthetic loopback worker + real GUI/IPC/project/media",postCount:1,nativeId:native,sha256:asset.sha256,adopted:false,calls},null,2));
 console.log(JSON.stringify({ok:true,syntheticWorker:true,postCount:1,autoAdopt:false}));
}finally{
 if(app)await app.close();
 if(server){server.closeAllConnections();await new Promise(ok=>server.close(ok));}
 await rm(root,{recursive:true,force:true});
}
