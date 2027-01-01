import { join, relative, isAbsolute, sep } from "node:path";
import { analyzeLetter, type LetterRequest } from "./letter-motion";
import type { WorkerRequest, WorkerResponse } from "./contracts";
import type { MediaTools } from "../media";

export async function measureCurrentLetter(request:LetterRequest,send:(r:WorkerRequest)=>Promise<WorkerResponse>,
  tools:MediaTools,identity:()=>string) {
  const instance=identity();
  const current=async()=>{
    const r=await send({kind:"snapshot"});
    if(r.kind!=="project" || r.snapshot.project.id!==request.projectId ||
       r.snapshot.revision!==request.revision || identity()!==instance) throw Error("工程、版本或会话已变，请重选片段。");
    return r;
  };
  const {directory,snapshot}=await current();
  const result=await analyzeLetter(snapshot,request,id=>{
    const asset=snapshot.assets.find(a=>a.id===id&&a.kind==="video");
    if(!asset||isAbsolute(asset.relativePath))throw Error("需要工程内已登记的原片。");
    const path=join(directory,asset.relativePath),rel=relative(directory,path);
    if(isAbsolute(rel)||!rel.startsWith("media"+sep))throw Error("请复核工程媒体位置。");
    return path;
  },tools);
  await current();
  return {...result,session:instance};
}
