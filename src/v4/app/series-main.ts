import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, dialog, type BrowserWindow } from "electron";
import { instanceKey } from "../core/instance";
import type { DesktopRequest, DesktopResponse, WorkerRequest, WorkerResponse } from "./contracts";

async function fingerprint(path:string){
  const st=await lstat(path);
  if(!st.isFile()||st.nlink!==1)throw Error("交付媒体不是独立普通文件。");
  const hash=createHash("sha256");
  for await(const bytes of createReadStream(path))hash.update(bytes);
  return hash.digest("hex");
}

type Receipt={plan:string;episodeId:string;file:string;sha256:string;technicalStatus:"pass"|"warning";creativeStatus:"unreviewed"};
async function prior(directory:string,name:string,plan:string,episodeId:string){
  try {
    const receipt=JSON.parse(await readFile(join(directory,name+".json"),"utf8")) as Receipt;
    if(receipt.plan===plan&&receipt.episodeId===episodeId&&
      (receipt.technicalStatus==="warning"||receipt.technicalStatus==="pass")&&
      /^ep-\d+-[a-f0-9-]{36}\.mp4$/.test(receipt.file)&&receipt.file.startsWith(name+"-")&&
      await fingerprint(join(directory,receipt.file))===receipt.sha256)return receipt;
  } catch { /* Missing or damaged receipts cannot authorize reuse. */ }
  return undefined;
}
let running=false;
export async function exportSeriesDialog(win:BrowserWindow,request:Extract<DesktopRequest,{kind:"exportSeries"}>,
  send:(r:WorkerRequest)=>Promise<WorkerResponse>):Promise<DesktopResponse>{
  if(running)throw Error("分集导出正在进行。");
  running=true;
  try {
    const {projectId,revision,episodeIds,normalizeAudio=false}=request;
    const state=async()=>{
      const s=await send({kind:"snapshot"});
      if(s.kind!=="project"||s.snapshot.project.id!==projectId||s.snapshot.revision!==revision)throw Error("作品修订已变，请重新选择分集。");
      return {key:instanceKey(s.directory),snapshot:s.snapshot};
    };
    const base=await state();
    const ordered=base.snapshot.episodes.filter(e=>episodeIds.includes(e.id)).map(e=>e.id);
    if(!ordered.length||JSON.stringify(ordered)!==JSON.stringify(episodeIds)||typeof normalizeAudio!=="boolean")
      throw Error("请按作品顺序选择不重复的分集。");
    const dest=await dialog.showOpenDialog(win,{title:"选择分集导出目录，续跑时选原来的父目录",properties:["openDirectory","createDirectory"]});
    if(dest.canceled||!dest.filePaths[0])return {kind:"cancelled"};
    const check=async()=>{if((await state()).key!==base.key)throw Error("工程实例已切换。");};
    await check();
    const spec={version:app.getVersion(),projectId,revision,instance:base.key,episodeIds,normalizeAudio};
    const plan=createHash("sha256").update(JSON.stringify(spec)).digest("hex");
    const directory=join(dest.filePaths[0],"aivora-series-"+plan.slice(0,20));
    await mkdir(directory,{recursive:true});
    if(!(await lstat(directory)).isDirectory())throw Error("请使用独立输出目录。");
    const persist=async(name:string,value:object)=>{
      const tmp=join(directory,randomUUID()+".tmp");
      await writeFile(tmp,JSON.stringify(value,null,2),{flag:"wx"});
      await rename(tmp,join(directory,name+".json"));
    };
    const receipts:Receipt[]=[];
    let reused=0;
    await persist("plan",{...spec,plan});
    for(const [index,episodeId] of episodeIds.entries()){
      const name="ep-"+String(index+1).padStart(3,"0");
      const output={kind:"export" as const,projectId,revision,episodeId,normalizeAudio};
      const last=await prior(directory,name,plan,episodeId);
      await check();
      if(last){
        if((await send({...output,validateOnly:true,outputPath:join(directory,last.file)})).kind!=="seriesValidated")throw Error("续跑检查中断。");
        receipts.push(last); reused++;continue;
      }
      const file=name+"-"+randomUUID()+".mp4";
      const outputPath=join(directory,file);
      const result=await send({...output,outputPath});
      if(result.kind!=="export"||result.projectId!==projectId||result.revision!==revision||!result.qc||
        result.qc.technicalStatus==="fail"||result.sha256!==result.qc.sha256||await fingerprint(outputPath)!==result.sha256)
        throw Error("分集 "+(index+1)+" 导出或技术复核未通过，保留此前完成的分集。");
      await check();
      const row:Receipt={file,plan,episodeId,sha256:result.sha256,technicalStatus:result.qc.technicalStatus,creativeStatus:"unreviewed"};
      await persist(name,row);
      receipts.push(row);
    }
    await check();
    for(const row of receipts)if(await fingerprint(join(directory,row.file))!==row.sha256)throw Error("分集文件已改变，请重试。");
    await persist("series",{...spec,plan,receipts});
    return {kind:"seriesExport",directory,written:receipts.length-reused,reused};
  }finally{running=false;}
}
