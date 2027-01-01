import {dialog, type BrowserWindow} from "electron";
import {randomUUID} from "node:crypto";
import {unlink} from "node:fs/promises";
import {join} from "node:path";
import {assertWritableDiskSpace, DEFAULT_MIN_FREE_BYTES} from "../core/disk-guard";
import type {MediaTools} from "../media";
import type {DesktopRequest, DesktopResponse, WorkerRequest, WorkerResponse} from "./contracts";
import {copyContinuityPreview} from "./continuity-preview";
import {publishPreview} from "./preview-protocol";
import {measureTrialOutput, type TrialReview} from "./letter-output";

type OutputRequest = Extract<DesktopRequest,{kind:"export"|"subtitleExport"|"handoff"}>;
type Exported = Extract<WorkerResponse,{kind:"export"}>;
type Send = (request:WorkerRequest)=>Promise<WorkerResponse>;

async function reviewTrial(output:Exported, root:string, tools:MediaTools, current:()=>boolean):Promise<TrialReview> {
  const unavailable = (reason:string) => ({status:"unavailable" as const,reason});
  const {qc,trialWindow:window} = output;
  const video=qc?.probe?.video;
  if(!window || !qc || !video || qc.sha256!==output.sha256 || video.startTick!==0 ||
      video.frameCount!==window.total || video.frameRate.num*window.rate.den!==video.frameRate.den*window.rate.num)
    return unavailable("无法核实试剪文件、总帧数或时基，请打开保存文件核对。");
  if(qc.byteLength>512*1024*1024)
    return unavailable("试剪大于 512 MiB，未建立回看副本，请打开保存文件核对。");

  // The preview protocol evicts files. Never give it the author's saved MP4.
  const cache=join(root,randomUUID()+".mp4");
  let privateCopy=false;
  try {
    if(!current()) return unavailable("工程或选版已变化，未载入旧试剪。");
    assertWritableDiskSpace(cache,qc.byteLength+DEFAULT_MIN_FREE_BYTES);
    await copyContinuityPreview(output.path,cache,qc);
    privateCopy=true;
    const motion=await measureTrialOutput(cache,window,tools);
    if(!current()) return unavailable("工程或选版已变化，未载入旧试剪。");
    const url=publishPreview(cache,"video/mp4","trial");
    privateCopy=false;
    return {status:"ready",url,window,motion};
  } catch {
    return unavailable("未能核实本地回看副本，请打开已导出的文件核对。");
  } finally {
    if(privateCopy) await unlink(cache).catch(()=>{});
  }
}

export async function exportDialog(win:BrowserWindow,request:OutputRequest,send:Send,
  root:string,tools:MediaTools,current:()=>boolean):Promise<DesktopResponse> {
  if(request.kind==="handoff"){
    const format=request.format===undefined?"otio":request.format;
    if(!["otio","kdenlive","fcpxml","premiere","jianying","all"].includes(format)) throw Error("未知的可编辑交付格式。");
    const compatible=format==="kdenlive";
    const selected=await dialog.showOpenDialog(win,{title:compatible?"选择 Kdenlive 兼容包的父目录":"选择可编辑素材包的父目录",properties:["openDirectory"]});
    if(selected.canceled||!selected.filePaths[0])return {kind:"cancelled"};
    const outputPath=join(selected.filePaths[0],`AIVORA-${compatible?"KDENLIVE":"OTIO"}-${randomUUID()}`);
    const result=await send({...request,format,outputPath});
    if(result.kind==="handoff"||result.kind==="cancelled")return result;
    throw Error("未取得交付包回执。");
  }
  if(request.kind==="subtitleExport"){
    const selected=await dialog.showSaveDialog(win,{title:"导出当前语言字幕 SRT（不覆盖）",defaultPath:"字幕.srt",filters:[{name:"字幕",extensions:["srt"]}]});
    if(selected.canceled||!selected.filePath)return {kind:"cancelled"};
    const result=await send({...request,outputPath:selected.filePath});
    if(result.kind==="subtitleExport"||result.kind==="cancelled")return result;
    throw Error("未取得字幕导出回执。");
  }
  const {letterTrial:trial,projectId,revision,normalizeAudio}=request;
  const selected=await dialog.showSaveDialog(win,{
    title:trial?"导出保声节拍试剪（不改工程）":"导出成片（不会覆盖已存在文件）",
    defaultPath:trial?"节拍对照-未采用.mp4":"成片.mp4",filters:[{name:"MP4 视频",extensions:["mp4"]}],
  });
  if(selected.canceled||!selected.filePath)return {kind:"cancelled"};
  if(trial&&(!current()||normalizeAudio))throw Error("试剪工程或模式已变，需保留原声并重新测量。");
  const result=await send({kind:"export",letterTrial:trial,revision,projectId,normalizeAudio,outputPath:selected.filePath});
  if(result.kind==="cancelled")return result;
  if(result.kind!=="export"||result.projectId!==projectId||result.revision!==revision)throw Error("未取得同版导出回执。");
  if(!trial)return result;
  const {trialWindow,...file}=result;
  if(trialWindow?.mapping.clipId!==trial.clipId)
    return {...file,trialReview:{status:"unavailable",reason:"未能核对试剪镜头，请打开保存文件。"}};
  return {...file,trialReview:await reviewTrial(result,root,tools,current)};
}
