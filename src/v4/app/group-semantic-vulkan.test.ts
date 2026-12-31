import {expect,it} from "vitest";
import {selectVulkanDevice,verifyVulkanLoad,vulkanInferenceArgs} from "./group-semantic-vulkan";
it("requires an official hardware list, excludes software devices and selects the most free VRAM",()=>{
 for(const text of ["Available devices:\n  (none)\n","Vulkan1: fake (4 MiB, 2 MiB free)","Available devices:\n  RPC0: server (8192 MiB, 8000 MiB free)","Available devices:\n  Vulkan0: llvmpipe (8192 MiB, 8000 MiB free)","Available devices:\n  Vulkan0: X (1 MiB, 2 MiB free)"])expect(()=>selectVulkanDevice(text)).toThrow("不回退 CPU");
 const device=selectVulkanDevice("Available devices:\n  Vulkan0: GPU A (8192 MiB, 5000 MiB free)\n  Vulkan1: GPU B (8192 MiB, 7000 MiB free)\n");
 expect(device).toBe("Vulkan1");expect(vulkanInferenceArgs(device)).toEqual(expect.arrayContaining(["--device",device,"--mmproj-device",device,"--gpu-layers","all","--fit","off"]));
 expect(()=>vulkanInferenceArgs("Vulkan0,CPU")).toThrow();
});
it("accepts only the pinned runtime's complete layer, actual GPU buffer and matching vision backend startup evidence",()=>{
 const model="/trusted/Qwen.gguf",device="Vulkan1",boundary="main: loading model: "+model;
 const log=["load_tensors: offloaded 29/29 layers to GPU","load_tensors:      Vulkan1 model buffer size =  1055.91 MiB","mtmd_backends: using Vulkan1 backend",boundary].join("\n");
 expect(()=>verifyVulkanLoad(log,device,model)).not.toThrow();
 for(const bad of [log.replace("29/29","1/29"),log.replace("Vulkan1 model","Vulkan0 model"),log.replace("1055.91","0.00"),log.replace("Vulkan1 backend","CPU backend"),log.replace(boundary,""),boundary+"\n"+log,log.replace(boundary,"mtmd_backends: using CPU backend\n"+boundary)])
  expect(()=>verifyVulkanLoad(bad,device,model)).toThrow("已丢弃");
});

// An opt-in real binary probe: on a CPU-only Linux host point at the actual
// verified release. No weights or media are needed for this negative test.
it.skipIf(!process.env.AIVORA_F06_VULKAN_NO_GPU_BUNDLE)("stops the production adapter at the verified official no-device probe before copying weights",async()=>{
 const {mkdtemp,readdir,rm}=await import("node:fs/promises"),{tmpdir}=await import("node:os"),{join}=await import("node:path");
 const {runLocalSemantic}=await import("./group-semantic-adapter");
 const staging=await mkdtemp(join(tmpdir(),"v4-f06-no-gpu-"));
 try{
  await expect(runLocalSemantic({modelDirectory:process.env.AIVORA_F06_VULKAN_NO_GPU_BUNDLE!,staging,clip:"absent",prompt:"not used",inputSha256:"never-used",schema:{},sampleCount:4,requireVulkan:true},AbortSignal.timeout(30_000))).rejects.toThrow("不回退 CPU");
  expect(await readdir(staging)).toEqual(["verified-runtime"]);
  expect(await readdir(join(staging,"verified-runtime"))).toContain("libggml-vulkan.so");
  expect(await readdir(join(staging,"verified-runtime"))).not.toContain("libggml-rpc.so");
 }finally{await rm(staging,{recursive:true,force:true});}
},40_000);
