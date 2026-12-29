import { useEffect, useMemo, useRef, useState } from "react";
import { validPage, type PageAlignment, type PagePoint } from "@shared/spatial-calibration";
import { sampleFrame } from "./contact-corners";
import { advanceSight, trackReport, trajectoryWarnings, type Sight } from "./contact-trail";

const button="rounded bg-[var(--bg-hover)] px-2 py-1 disabled:opacity-40";
const percent=(v?:number)=>v===undefined?"未知":(100*v).toFixed(1)+"%";

function waitFor(video:HTMLVideoElement,event:"loadeddata"|"seeked",signal:AbortSignal) {
  return new Promise<void>((resolve,reject)=>{
    function cleanup(){
      clearTimeout(timer);
      video.removeEventListener(event,ready);
      video.removeEventListener("error",fail);
      signal.removeEventListener("abort",fail);
    }
    function ready(){cleanup();resolve();}
    function fail(){cleanup();reject(Error("未能读取对应帧，请手动定位。"));}
    const timer=setTimeout(fail,5000);
    video.addEventListener(event,ready);
    video.addEventListener("error",fail);
    signal.addEventListener("abort",fail);
    if(signal.aborted) fail();
  });
}

// Decode only from the same local blob that LocalClip has already hashed.
// The visible player must stay pinned to the author's chosen frame.
async function follow(url:string,real:string,source:PageAlignment,at:number,signal:AbortSignal) {
  const count=Math.ceil((at-source.sourceSec)*12);
  if(count<1 || count>24 || new URL(url).protocol!=="blob:") throw Error("请先在两秒内补标一个中间节点。");
  const video=document.createElement("video");
  video.muted=true;
  video.preload="auto";
  const image=new Image();
  image.src=real;
  await image.decode();
  if(signal.aborted) throw Error();
  try {
    const ready=waitFor(video,"loadeddata",signal);
    video.src=url;
    await ready;
    const scale=Math.min(1,288/Math.max(image.width,image.height));
    const w=Math.round(image.width*scale),h=Math.round(image.height*scale);
    if(Math.min(w,h)<36 || Math.abs(video.videoWidth*image.height/(video.videoHeight*image.width)-1)>.01)
      throw Error("画幅不一致或画面过小，请手动定位。");
    let prev:ReturnType<typeof sampleFrame>|undefined;
    let suggestion:Sight=source;
    const observations:Sight[]=[];
    for(let n=0;n<=count;n++){
      if(signal.aborted) throw Error();
      const t=source.sourceSec+(at-source.sourceSec)*n/count;
      if(n!==count && Math.abs(video.currentTime-t)>.0001) {
        const moved=waitFor(video,"seeked",signal);
        video.currentTime=t;
        await moved;
      }
      if(n!==count && (video.seeking || video.readyState<2 || Math.abs(video.currentTime-t)>.002))
        throw Error("源帧定位未完成，请重新核对。");
      const current=sampleFrame(n===count?image:video,w,h);
      if(prev) {
        suggestion=advanceSight(prev,current,suggestion);
        observations.push(suggestion);
      }
      prev=current;
    }
    return {suggestion,warnings:trajectoryWarnings(source,observations,w/h)};
  } finally { video.removeAttribute("src"); video.load(); }
}

function Marks({real,sight}:{real:string;sight:Sight}) {
  const [grip,a,b]=sight.witnesses;
  const points:[string,PagePoint|undefined][]=[["夹",grip],["纸",sight.motion?.paper],["脊",sight.motion?.spine]];
  return <div className="relative mx-auto max-w-[320px]">
    <img className="block w-full" alt="本帧跟踪建议，页框为青色，压边为橙色" src={real}/>
    <svg viewBox="0 0 1 1" preserveAspectRatio="none" className="absolute inset-0 h-full w-full" fill="none" strokeWidth={2}>
      {validPage(sight.real) && <polygon points={sight.real.map(p=>p.join(",")).join(" ")} stroke="#22d3ee" vectorEffect="non-scaling-stroke"/>}
      {a && b && <line x1={a[0]} x2={b[0]} y1={a[1]} y2={b[1]} stroke="#f59e0b" vectorEffect="non-scaling-stroke"/>}
    </svg>
    {points.map(([label,p])=>p && <span className="absolute rounded bg-black/70 text-white" key={label}
      style={{left:percent(p[0]),top:percent(p[1]),transform:"translate(-50%,-50%)"}}>{label}</span>)}
  </div>;
}

type Props={
  url:string; real:string; prior?:PageAlignment; at:number; sight:Sight; aspect:number;
  onAdopt:(suggestion:Sight)=>void;
};
export function ContactTrail({url,real,prior,at,sight,aspect,onAdopt}:Props) {
  const [result,setResult]=useState<Sight>();
  const [warnings,setWarnings]=useState<string[]>([]);
  const [status,setStatus]=useState("");
  const [busy,setBusy]=useState(false);
  const controller=useRef<AbortController|null>(null);
  useEffect(()=>()=>{
    controller.current?.abort();
  },[url,real,prior,at]);
  const report=useMemo(()=>prior && trackReport(prior,sight,aspect),[prior,sight,aspect]);
  if(!prior) return <p>没有同一次尝试的较早标点。先标夹紧，再将预演和源片移到平移或停留节点。重夹后请从本次夹点开始。</p>;
  async function locate(start:PageAlignment) {
    const task=new AbortController();
    controller.current?.abort();
    controller.current=task;
    setBusy(true);setResult(undefined);setWarnings([]);setStatus("正在跟踪同版源片…");
    try {
      const {suggestion:proposal,warnings:flags}=await follow(url,real,start,at,task.signal);
      if(task.signal.aborted) return;
      setWarnings(flags);
      if(!proposal.real.length && !proposal.witnesses.length && !proposal.motion?.paper && !proposal.motion?.spine){
        setStatus("纹理不足、遮挡或位移过大，请手标。");return;
      }
      setResult(proposal);
      setStatus([proposal.real.length?"页框已定位":"页框未知",proposal.witnesses[0]?"夹点已定位":"夹点未知",
        proposal.witnesses[2]?"压边已定位":"压边未知",proposal.motion?.paper?"纸角已定位":"纸角未知",
        proposal.motion?.spine?"书脊已定位":"书脊未知"].join(" · "));
    } catch(e) {
      if(!task.signal.aborted)setStatus(e instanceof Error?e.message:"定位失败，请手标。");
    } finally {
      if(!task.signal.aborted)setBusy(false);
    }
  }

  const fillPage=sight.real.length===0 && result && validPage(result.real);
  const canFill=fillPage || (validPage(sight.real) && result && (
    (!sight.witnesses.length && result.witnesses.length>0) ||
    (!sight.motion?.paper && result.motion?.paper) || (!sight.motion?.spine && result.motion?.spine)));
  return <div className="space-y-1 border-l-2 border-teal-600 pl-2" data-testid="contact-trail">
    <p>源片 {prior.phase} {prior.sourceSec.toFixed(3)} 秒 → 本帧 {at.toFixed(3)} 秒。两帧请用同一组页角和实物标点。
      {prior.attempt ? "只在同一次尝试内比较。" : "尝试归属未知，不能拼接不同片段的接触和移动。"}
      跟踪约每秒采 12 帧，可能遗漏短暂滑脱。</p>
    <button type="button" className={button} disabled={busy}
      onClick={()=>void locate(prior)}>从{prior.phase}跟踪页角、书脊与夹点</button>
    {busy && <button type="button" className={button} onClick={()=>{
      controller.current?.abort();setBusy(false);setStatus("已取消");
    }}>取消</button>}
    {status && <p role="status">{status}</p>}
    {!!warnings.length && <p className="text-amber-400">跟踪建议 · {warnings.join("")}</p>}
    {result && <>
      <Marks real={real} sight={result}/>
      <p>青框为压页，橙线为压边。只追踪相似纹理，可能跟错字迹。请核对建议位置，未找到的点不会补造。</p>
      {canFill ? <button type="button" className={button} onClick={()=>{onAdopt(result);setResult(undefined);setStatus("已试叠空缺标点，核实后再保存。");}}>
        试叠空缺标点</button> : <p>{validPage(sight.real)?"已有标点会保留。":"请先手标四个页角。"}</p>}
    </>}
    {validPage(sight.real) && (report ? <>
      <p>页角最大移动 {percent(report.pageDrift)}，按书页平面对齐后的书脊偏差 {percent(report.spineResidual)}。
        {report.pageDrift>.02?"可能有运镜或书页移动。":""}
        {report.spineResidual===undefined?"请在两帧标同一处书脊，才能复查机位。":report.spineResidual>.02?"平面不稳，请重标或分段核对。":""}</p>
      <p>按画高估算，指腹水平移动 {percent(report.hand && report.hand[0]*aspect)}，
        纸角水平移动 {percent(report.paper && report.paper[0]*aspect)}，正值向右。手纸位移差 {percent(report.slip)}，
        压边漂移 {percent(report.edgeDrift)}，纸角离开压边 {percent(report.reveal)}。</p>
      <p className="text-amber-400">
        {report.slip!==undefined && report.slip>.025 && "疑似滑脱，请重看片中手纸接触。"}
        {report.edgeDrift!==undefined && report.edgeDrift>.02 && "压边有移动，请核对是否翻页。"}
        {report.reveal!==undefined && report.reveal<=.005 && "未见纸角明显远离压边。"}
        仅比较标点。回落、手指遮挡或只抬起纸角时，抽出结果待核。纸张全长不明时，不能用可见面积或预演目标判定半抽。
        请回看两节点间的动作，持续夹稳时的停顿可以保留。
      </p>
    </>:<p>两帧透视差异过大，位移未知。</p>)}
  </div>;
}
