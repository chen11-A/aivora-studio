import { z } from "zod";
import { localJson,type TrustedComfyInstance,type ComfyNetworkDependencies } from "./network";
import { reviewedNodeNames,type ComfyObjectInfo } from "./workflow";
export interface ComfyObservation{
  readonly instance:TrustedComfyInstance;
  readonly version:string;
  readonly devices:readonly {name:string;type:string;vramTotal:number|null;vramFree:number|null}[];
  readonly objectInfo:ComfyObjectInfo;
  readonly observedAt:number;
  readonly status:"metadata-only";
}
const stats=z.object({system:z.object({comfyui_version:z.string().min(1)}),devices:z.array(z.object({
  name:z.string(),type:z.string(),vram_total:z.number().optional(),vram_free:z.number().optional(),
}))});
const info=z.object({input:z.object({required:z.record(z.unknown()).optional(),optional:z.record(z.unknown()).optional()}),
  output:z.array(z.string()),python_module:z.string().optional(),api_node:z.boolean().optional(),output_node:z.boolean().optional()});
export async function inspectComfy(instance:TrustedComfyInstance,deps:ComfyNetworkDependencies):Promise<ComfyObservation>{
  instance=Object.freeze({...instance});
  const s=stats.safeParse(await localJson(instance,deps,"/system_stats"));
  if(!s.success)throw new Error("Worker 系统状态响应无效。");
  const raw=z.record(z.unknown()).safeParse(await localJson(instance,deps,"/object_info"));
  if(!raw.success)throw new Error("Worker 节点目录响应无效。");
  const objectInfo:ComfyObjectInfo={};
  for(const name of reviewedNodeNames){
    const p=info.safeParse(raw.data[name]);
    if(p.success)objectInfo[name]=p.data;
  }
  return {instance,version:s.data.system.comfyui_version,devices:s.data.devices.map(d=>({
    name:d.name,type:d.type,vramTotal:d.vram_total??null,vramFree:d.vram_free??null,
  })),objectInfo,observedAt:Date.now(),status:"metadata-only"};
}
