import {spawn} from "node:child_process";
import {constants} from "node:fs";
import {access,chmod,copyFile,lstat,mkdir,realpath,statfs,writeFile} from "node:fs/promises";
import {availableParallelism,freemem} from "node:os";
import {join,sep} from "node:path";
import {performance} from "node:perf_hooks";
import {checkAbort,fingerprint} from "../media/process";
import {GROUP_SEMANTIC_LIMITS as limits,type SemanticModelEvidence} from "./group-semantic-contract";
import {selectVulkanDevice,vulkanInferenceArgs,verifyVulkanLoad,vulkanPlugin} from "./group-semantic-vulkan";
import {localSemanticDescriptor as descriptor} from "./group-semantic-runtime-descriptor";

export type SemanticAdapterInput={modelDirectory:string;requireVulkan?:true;staging:string;clip:string;inputSha256:string;prompt:string;schema:object;sampleCount:number};
export type SemanticAdapter=(input:SemanticAdapterInput,signal:AbortSignal)=>Promise<{raw:string;model:SemanticModelEvidence}>;
const control="/usr/bin/prlimit",ffmpegDir="/usr/bin";
const binary="llama-mtmd-cli";
const GIB=1024**3;

export function localSemanticSupported(){return process.platform==="linux"&&process.arch==="x64";}
/** All official CLI calls, including probes, use its actual offline mode. */
export function localSemanticChildArgs(executable:string,args:readonly string[]){
 return ["--as="+7*GIB,"--cpu=720","--",executable,"--offline",...args];
}
async function childRun(executable:string,args:string[],cwd:string,signal:AbortSignal,confirm?:{device:string;model:string}){
 checkAbort(signal);
 return await new Promise<{stdout:string;stderr:string}>((resolve,reject)=>{
  // Private, verified executable; no inherited credentials, provider settings, proxy,
  // alternate GPU/RPC backend or command shell. Terminate the Linux process group.
  const child=spawn(control,localSemanticChildArgs(executable,args),{cwd,detached:true,windowsHide:true,stdio:["ignore","pipe","pipe"],env:{PATH:"/usr/bin:/bin",LANG:"C.UTF-8",LC_ALL:"C.UTF-8",HOME:cwd,TMPDIR:cwd}});
  let stdout="",stderr="",startup="",confirmed=false,fault:Error|undefined;
  const stop=(error:Error)=>{fault=error;if(child.pid)try{process.kill(-child.pid,"SIGKILL");}catch{child.kill("SIGKILL");}};
  const cancel=()=>{
   const batches=[...stderr.matchAll(/encoding mtmd batch, n_chunks = \d+ \(done = (\d+), total = (\d+)\)/g)];
   const last=batches.at(-1);
   const stage=last?`最后已记录视觉批次开始 ${last[1]}/${last[2]}`:"未记录完整视觉批次进度";
   stop(Error(`本地剧情分析已取消或超过180秒（${stage}；输出 ${Buffer.byteLength(stdout,"utf8")} 字节，未接受完整候选）。`));
  };
  signal.addEventListener("abort",cancel,{once:true});if(signal.aborted)cancel();
  child.stdout.setEncoding("utf8");child.stderr.setEncoding("utf8");
  child.stdout.on("data",(part:string)=>{if(fault)return;stdout+=part;if(stdout.length>64*1024)stop(Error("本地模型响应超过限制。"));});
  child.stderr.on("data",(part:string)=>{
   stderr=(stderr+part).slice(-64*1024);
   if(!confirm||confirmed||fault)return;
   startup+=part.slice(0,128*1024-startup.length);
   if(startup.includes("main: loading model: "+confirm.model+"\n")||startup.length>=128*1024){
    try{verifyVulkanLoad(startup,confirm.device,confirm.model);confirmed=true;startup="";}
    catch(error){stop(error instanceof Error?error:Error("未能核实 GPU 加载。"));}
   }
  });
  child.on("error",error=>{fault=error;});
  child.on("close",code=>{signal.removeEventListener("abort",cancel);if(fault)return reject(fault);if(code!==0)return reject(Error("本地视频模型运行失败："+code+"；请核对已安装环境或继续手动登记。"));if(confirm&&!confirmed)return reject(Error("未能核验 GPU 启动证据，未接受候选。"));resolve({stdout,stderr});});
 });
}
async function containedFile(directory:string,name:string){
 let file:string;try{file=await realpath(join(directory,name));}catch{throw Error("离线模型目录缺少受支持版本文件："+name);}
 if(!file.startsWith(directory+sep)||!(await lstat(file)).isFile())throw Error("离线模型目录缺少可信官方文件。");
 return file;
}
async function checkedCopy(from:string,to:string,sha256:string,signal:AbortSignal,size?:number){
 const info=await lstat(from);if(size!==undefined&&info.size!==size)throw Error("本地模型文件大小与受支持版本不一致。");
 checkAbort(signal);
 await copyFile(from,to,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);
 const actual=await fingerprint(to,signal);
 if(actual.sha256!==sha256||(size!==undefined&&actual.byteLength!==size))throw Error("离线运行库或权重的SHA-256与受支持官方版本不一致。");
}
export const runLocalSemantic:SemanticAdapter=async(input,signal)=>{
 if(input.requireVulkan!==undefined&&input.requireVulkan!==true)throw Error("未知的本地剧情模型后端。");
 if(!localSemanticSupported())throw Error("当前仅提供 Linux x64 本地实验运行器（完整推理尚未验收）；仍可使用手工分段。");
 if(input.sampleCount<4||input.sampleCount>descriptor.capabilities.maxSampleFrames||input.sampleCount%2!==0)throw Error("本地模型采样数量无效。");
 try{await Promise.all([control,join(ffmpegDir,"ffmpeg"),join(ffmpegDir,"ffprobe")].map(p=>access(p,constants.X_OK)));}catch{throw Error("本地视频模型需要系统 FFmpeg、FFprobe 及 prlimit；未启动模型。");}
 let root:string,runtimeRoot:string;
 try{root=await realpath(input.modelDirectory);runtimeRoot=await realpath(join(root,descriptor.runtimeDirectory));}catch{throw Error("所选离线模型目录缺少官方运行库或未安装。请查看安装说明；仍可手动登记。");}
 if(!runtimeRoot.startsWith(root+sep))throw Error("请选择包含完整官方运行库和GGUF文件的本地目录。");
 const files=input.requireVulkan?{...descriptor.files,...vulkanPlugin}:descriptor.files;
 const runtime=join(input.staging,"verified-runtime");await mkdir(runtime,{mode:0o700});
 for(const [name,file] of Object.entries(files)){
  await checkedCopy(await containedFile(runtimeRoot,name),join(runtime,name),file.sha256,signal,file.size);
 }
 const executable=join(runtime,binary);await chmod(executable,0o700);
 const preflight=AbortSignal.any([signal,AbortSignal.timeout(15_000)]);
 const version=await childRun(executable,["--version"],runtime,preflight),help=await childRun(executable,["--help"],runtime,preflight);
 if(!(version.stdout+version.stderr).includes("build 13844, commit 4a1463166")||!["--offline","--video","--json-schema-file","--no-mmproj-offload","--video-ffmpeg-dir"].every(flag=>(help.stdout+help.stderr).includes(flag)))throw Error("本地运行库未实际提供要求的视频/结构化输出能力。");
 let device:string|undefined;
 if(input.requireVulkan){
  if(!["--list-devices","--device","--mmproj-device","--mmproj-offload","--fit","--log-verbosity"].every(flag=>(help.stdout+help.stderr).includes(flag)))throw Error("该官方运行器不支持要求的离线 GPU 配置。");
  // The pinned CLI can exit successfully with no hardware. Never load weights on that result.
  device=selectVulkanDevice((await childRun(executable,["--list-devices"],runtime,preflight)).stdout);
 }
 const free=await statfs(input.staging);
 if(free.bavail*free.bsize<descriptor.model.size+descriptor.projector.size+64*1024*1024||freemem()<3.5*GIB)throw Error("本地实验模型需要约1.7GB可用临时磁盘及至少3.5GiB可用内存；未运行模型。");
 const model=join(input.staging,descriptor.model.name),projector=join(input.staging,descriptor.projector.name);
 await checkedCopy(await containedFile(root,descriptor.model.name),model,descriptor.model.sha256,signal,descriptor.model.size);
 await checkedCopy(await containedFile(root,descriptor.projector.name),projector,descriptor.projector.sha256,signal,descriptor.projector.size);
 const schema=join(input.staging,"model-schema.json");await writeFile(schema,JSON.stringify(input.schema),{flag:"wx",mode:0o600});
 const threads=String(Math.max(1,Math.min(availableParallelism(),4))),start=performance.now();
 const inference=AbortSignal.any([signal,AbortSignal.timeout(limits.timeoutMs)]);
 const result=await childRun(executable,["-m",model,"--mmproj",projector,...(device?vulkanInferenceArgs(device):["--no-mmproj-offload","-ngl","0"]),"-t",threads,"-tb",threads,"-c","4096","-n","768","--seed","101","--temp","0","--video-fps","2","--video-timestamp-interval","1000","--video-ffmpeg-dir",ffmpegDir,"--video",input.clip,"--json-schema-file",schema,"-p",input.prompt],runtime,inference,device?{device,model}:undefined);
 checkAbort(signal);
 if((await fingerprint(input.clip,signal)).sha256!==input.inputSha256)throw Error("模型采样片实际内容已改变。");
 return {raw:result.stdout.trim(),model:{id:descriptor.id,revision:descriptor.revision,runtime:descriptor.runtime+(device?" / "+device+"（模型及视觉投影器上载已核验；质量未验收）":""),modelSha256:descriptor.model.sha256,projectorSha256:descriptor.projector.sha256,inputSha256:input.inputSha256,elapsedMs:Math.round(performance.now()-start)}};
};
