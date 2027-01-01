import {dialog,type BrowserWindow} from "electron";
import {createHash,randomUUID} from "node:crypto";
import {copyFile,writeFile} from "node:fs/promises";
import {constants} from "node:fs";
import {join,resolve,relative,sep,isAbsolute} from "node:path";
import {type MediaTools} from "../media";
import {finishRender} from "../media/render-finish";
import {withRegularContinuityFile,readContinuityChunks} from "./continuity-files";
import {publishPreview} from "./preview-protocol";
import {selectedLetterSource} from "./letter-motion";
import {renderedPoints,readRenderFrames} from "./render-frames";
import {priceRender} from "./render-vision";
import type {DesktopResponse,WorkerRequest,WorkerResponse} from "./contracts";
import type {CloudGatewayContext} from "./cloud-gateway";
import type {TrialRequest} from "./letter-trial";
import type {TrialWindow} from "./letter-output";
import type {RenderRequest,RenderAnswer} from "./render-contract";

type File=Extract<DesktopResponse,{kind:"export"}>;
type Basis={file:File;trial:TrialRequest;w:TrialWindow};
async function matches(path:string,size:number,sha:string){
  await withRegularContinuityFile(path,size,async (file,bytes)=>{
    const h=createHash("sha256");
    await readContinuityChunks(file,bytes,b=>{h.update(b);});
    if(bytes!==size||h.digest("hex")!==sha)throw Error("视频内容已改变，请重新导出和核对。");
  });
}

// Renderer input cannot designate a file to read or transmit. Only the last
// successful native trial from this project session can supply pixels.
class RenderSession {
  private basis?:Basis;
  private quote?:ReturnType<typeof priceRender>;
  private frames?:Awaited<ReturnType<typeof readRenderFrames>>;
  private busy=false;
  remember(file:File,trial:TrialRequest,w:TrialWindow){
    this.quote=undefined;this.frames=undefined;this.basis={file,trial,w};
  }
  async act(r: RenderRequest,win:BrowserWindow,send:(r:WorkerRequest)=>Promise<WorkerResponse>,tools:MediaTools,
            root:string,session:()=>string,ctx:CloudGatewayContext,owns:(id:string)=>boolean):Promise<RenderAnswer|{kind:"cancelled"}>{
    const old=this.basis;
    if(this.busy||!old||!old.file.qc||!old.trial.candidateTakeId)throw Error("请等候当前操作完成或重新导出试剪。");
    const {file,trial,w}=old, size=old.file.qc.byteLength;
    const checked=this.quote;
    this.quote=undefined;
    this.busy=true;
    try{
      const current=async()=>{
        const row=await send({kind:"snapshot"});
        if(old!==this.basis||session()!==trial.session||r.sha256!==file.sha256||r.projectId!==file.projectId||
          r.revision!==file.revision||row.kind!=="project"||row.snapshot.revision!==r.revision||row.snapshot.project.id!==r.projectId)
          throw Error("工程、会话或试剪已变化，请重新核对。");
        return row;
      };
      const {snapshot,directory}=await current();
      const {plan,asset,take,shot}=selectedLetterSource(snapshot,{kind:"letterMotion",projectId:r.projectId,
        revision:r.revision,clipId:trial.clipId,candidateTakeId:trial.candidateTakeId});
      const media=resolve(directory,asset.relativePath);
      if(isAbsolute(asset.relativePath)||!relative(directory,media).startsWith("media"+sep))throw Error("候选不在工程内。");
      const verify=async()=>{
        await matches(file.path,size,file.sha256);
        await matches(media,asset.byteLength,asset.sha256);
        await current();
      };
      if(r.action==="confirm"){
        if(!checked)throw Error("请先核价，旧单不会重发。");
        return await checked.confirm(r);
      }
      const pts=renderedPoints(w,plan.videoSpans);
      await verify();
      if(r.action==="inspect"){
        this.frames=undefined;
        const actual=await readRenderFrames(file.path,pts.frames,tools);
        await verify();
        const frames=[];
        for(const {id,frame,bytes} of actual){
          const p=join(root,randomUUID()+".png");
          await writeFile(p,bytes,{flag:"wx"});
          frames.push({id,frame,image:publishPreview(p,"image/png")});
        }
        await current();this.frames=actual;
        return {kind:"renderFrames",frames};
      }
      if(r.action==="quote"){
        if(!this.frames||!take.id.startsWith("take:"))throw Error("请先核对实际成片静帧和候选。");
        const link={videoId:take.id.slice(5),shotId:shot.id,mediaSha256:asset.sha256,renderSha256:file.sha256};
        const q=priceRender(ctx,{projectId:r.projectId,revision:r.revision,link,images:this.frames,question:r.question,
          path:file.path,owns,verify});
        if(!q.review.message)this.quote=q;
        return { ...q.review };
      }
      if(r.action!=="finish")throw Error("不支持的试剪操作。");
      if(w.rate.num!==30*w.rate.den||w.mapping.outputFrames!==150||w.mapping.outputStart!==99||
        w.mapping.outputStable!==120||w.mapping.touch?.output!==11||!trial.shadowOverlaySha||
        !plan.videoSpans.some(s=>s.outputStartFrame===pts.revealFirst&&s.outputFrames>=55))
        throw Error("本次取信模板仅支持已核对的五秒节拍、校字层和反应镜前段。");
      const selected=await dialog.showSaveDialog(win,{title:"另存精剪，不覆盖试剪或工程",
        defaultPath:"取信精剪.mp4",filters:[{name:"MP4 视频",extensions:["mp4"]}]});
      if(selected.canceled||!selected.filePath)return {kind:"cancelled"};
      const output=await finishRender(file.path,selected.filePath,w.total,tools,{...r,...pts},verify);
      let url:string|undefined;
      try{
        const temp=join(root,randomUUID()+".mp4");
        await copyFile(output.path,temp,constants.COPYFILE_EXCL);
        url=publishPreview(temp,"video/mp4","trial");
      }catch{output.note+=" · 请在输出文件回看";}
      return {kind:"renderFile",...output,url};
    }finally{this.busy=false;}
  }
}
export const renderSession=new RenderSession();
