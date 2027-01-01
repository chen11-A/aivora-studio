/** llama.cpp b13844 Ubuntu x64 Vulkan: all other allowlisted files have the same bytes as the CPU archive. */
export const vulkanPlugin={"libggml-vulkan.so":{size:14628512,sha256:"8b5bca84bae14cf4a1202a0a417d239ba881d534a3de7b2c9857250d5e2b57a4"}} as const;

export function selectVulkanDevice(stdout:string):string{
 const [,table]=stdout.split(/^Available devices:\s*$/m);
 const devices=[...(table??"").matchAll(/^ {2}(Vulkan\d+): ([^\r\n]+) \((\d+) MiB, (\d+) MiB free\)\s*$/gm)]
  .filter(([, ,description,total,free])=>!/(?:llvmpipe|lavapipe|swiftshader|software rasterizer)/i.test(description!)&&Number(free)>0&&Number(free)<=Number(total));
 devices.sort((a,b)=>Number(b[4])-Number(a[4]));
 if(!devices.length)throw Error("官方离线运行器未列出可用的 Vulkan 硬件 GPU；未启动模型，不回退 CPU。请检查设备及系统驱动。");
 return devices[0]![1]!;
}

export function vulkanInferenceArgs(device:string){
 if(!/^Vulkan\d+$/.test(device))throw Error("未知的离线 GPU 设备。");
 return ["--device",device,"--split-mode","none","--gpu-layers","all","--fit","off","--mmproj-offload","--mmproj-device",device,"--log-verbosity","4","--no-log-timestamps","--no-log-prefix","--log-colors","off"];
}

/** Require evidence from the verified CLI's startup stderr, before it receives any user/model text. */
export function verifyVulkanLoad(startup:string,device:string,model:string){
 const lines=startup.split(/\r?\n/),boundary=lines.indexOf("main: loading model: "+model);
 const logs=boundary<0?[]:lines.slice(0,boundary);
 const layers=logs.filter(l=>l.startsWith("load_tensors: offloaded ")).map(l=>/^load_tensors: offloaded ([1-9]\d*)\/([1-9]\d*) layers to GPU$/.exec(l));
 const buffers=logs.map(l=>/^load_tensors:\s+(Vulkan\d+) model buffer size =\s+(\d+(?:\.\d+)?) MiB$/.exec(l)).filter(x=>!!x);
 const projectors=logs.filter(l=>l.startsWith("mtmd_backends: using "));
 if(layers.length!==1||!layers[0]||layers[0][1]!==layers[0][2]||!buffers.some(x=>x[1]===device&&Number(x[2])>0)||buffers.some(x=>x[1]!==device)||!projectors.length||projectors.some(l=>l!=="mtmd_backends: using "+device+" backend")){
  throw Error("未能核验所选 GPU 的模型及视觉投影器实际加载；已丢弃本次结果，不回退 CPU。");
 }
}
