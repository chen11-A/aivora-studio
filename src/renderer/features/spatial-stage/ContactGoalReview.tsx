import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectWorkspace } from "@shared/types/domain";
import { goalTravelIssue, visibleRetainingEdge, type GoalReview, type PageAlignment, type PagePoint as Point } from "@shared/spatial-calibration";
import { getDesktopClient } from "../../lib/desktop-client";
import { comparePlate, sampleFrame } from "./contact-corners";
import { inPicture, markedVisibility, motionReport, type guidedMotion } from "./contact-projection";

type ReviewProps = {
  projectId:string;
  choices:NonNullable<ProjectWorkspace["endFrameCandidates"]>;
  real:string;
  mirrored:boolean;
  model:ReturnType<typeof guidedMotion>;
  witnesses:Point[];
  paperMark?:Point;
  zone?:PageAlignment["protectedRect"];
  review?:GoalReview;
  onChange:(review?:GoalReview)=>void;
};
const btn="rounded bg-[var(--bg-hover)] px-1.5 py-1 disabled:opacity-40";
const labels=["夹点","相同纸角","压边起点","压边终点","整纸左上","整纸右上","整纸右下","整纸左下",
  "指腹遮挡左上","指腹遮挡右上","指腹遮挡右下","指腹遮挡左下"];
const pct=(n:number)=>(100*n).toFixed(1)+"%";
const mark=(p:Point)=>p.join(",");
const maxBytes=20*1024*1024;

async function candidate(projectId:string,path:string) {
  const url=getDesktopClient().mediaUrl(projectId,path);
  if(new URL(url).protocol!=="aivora-media:") throw Error("仅支持桌面端本地尾帧。");
  const res=await fetch(url,{cache:"no-store",redirect:"error"});
  if(res.status!==200 || Number(res.headers.get("Content-Length"))>maxBytes) throw Error("本机目标图缺失或超过 20 MB。");
  return res.blob();
}

async function compare(real:string,blob:Blob,expected?:string) {
  if(blob.size<33 || blob.size>maxBytes) throw Error("请选用 20 MB 以内的 PNG 目标图。");
  const bytes=await blob.arrayBuffer();
  const data=new DataView(bytes);
  const w=data.getUint32(16),h=data.getUint32(20);
  if(data.getUint32(0)!==0x89504e47 || data.getUint32(4)!==0x0d0a1a0a ||
    data.getUint32(12)!==0x49484452 || !w || !h || w*h>24000000 || Math.max(w,h)>16384)
    throw Error("请选用 2400 万像素以内的同机位 PNG 静帧。");
  const sha256=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),n=>n.toString(16).padStart(2,"0")).join("");
  if(expected && sha256!==expected.toLowerCase()) throw Error("候选文件已变化，请刷新项目后核对。");
  const source=new Image(), goal=new Image();
  const url=URL.createObjectURL(new Blob([bytes],{type:"image/png"}));
  try {
    source.src=real;
    goal.src=url;
    await Promise.all([source.decode(),goal.decode()]);
    const aspect=source.width/source.height;
    if(Math.abs(aspect/(w/h)-1)>.01 || goal.width!==w || goal.height!==h)
      throw Error("两图画幅或朝向不一致，请重新选择同机位目标。");
    const scale=Math.min(1,480/Math.max(source.width,source.height));
    const width=Math.round(source.width*scale), height=Math.round(source.height*scale);
    const a=sampleFrame(source,width,height), b=sampleFrame(goal,width,height);
    const canvas=document.createElement("canvas");
    const thumbScale=Math.min(1,1280/Math.max(w,h));
    canvas.width=Math.max(1,Math.round(w*thumbScale)); canvas.height=Math.max(1,Math.round(h*thumbScale));
    const ctx=canvas.getContext("2d");
    if(!ctx) throw Error("无法读取目标图。");
    ctx.drawImage(goal,0,0,canvas.width,canvas.height);
    return {sha256,a,b,aspect,image:canvas.toDataURL()};
  } finally { URL.revokeObjectURL(url); }
}

function pointer(event:React.MouseEvent<HTMLElement>):Point {
  const rect=event.currentTarget.getBoundingClientRect();
  return [(event.clientX-rect.left)/rect.width,(event.clientY-rect.top)/rect.height];
}

export function ContactGoalReview({projectId,choices,real,mirrored,model,witnesses,paperMark,zone,review,onChange}:ReviewProps) {
  const [photo,setPhoto]=useState<Awaited<ReturnType<typeof compare>>>();
  const [message,setMessage]=useState("");
  const [mix,setMix]=useState(100);
  const [guide,setGuide]=useState(true);
  const counter=useRef(0);
  useEffect(()=>()=>{counter.current++;},[]);
  async function open(input:Promise<Blob>,expected?:string) {
    const serial=++counter.current;
    if (review) onChange({...review,checked:false});
    setMessage("正在本机核对文件与画幅…");
    setPhoto(undefined);
    try {
      const next=await compare(real,await input,expected);
      if(counter.current!==serial) return;
      const reused=review?.sha256===next.sha256;
      if(!reused) onChange({sha256:next.sha256,points:[],checked:false});
      setMix(100);
      setPhoto(next);
      setMessage(reused?"摘要一致，恢复此图的标点。":"请核对同机位、纸角和压边。换图后须重新标记。");
    } catch(error) {
      if(counter.current===serial) setMessage(error instanceof Error?error.message:"无法读取本地目标图。");
    }
  }
  const points=review?.points ?? [];
  const [grip,,edgeA,edgeB]=points;
  const [origin,edgeStart,edgeEnd]=witnesses;
  const sourcePaper=review?.sourcePaper;
  const pair=photo && review && photo.sha256===review.sha256;
  const stats=useMemo(()=>photo && pair && comparePlate(photo.a,photo.b,zone),[photo,pair,zone]);
  const report=photo && pair && model && origin && sourcePaper && motionReport(model,photo.aspect,
    edgeStart && edgeEnd && visibleRetainingEdge(witnesses) ? [origin,sourcePaper,edgeStart,edgeEnd]:[origin,sourcePaper],points);
  const visibility=grip && edgeA && edgeB && markedVisibility(points.slice(4,8),points.slice(8),grip,edgeA,edgeB);
  const validEdge=grip && edgeA && edgeB && visibleRetainingEdge([grip,edgeA,edgeB]);
  const rectReady=points.length===4 || !!visibility;
  const travel=photo && pair && model && inPicture(model.grip) && inPicture(model.destination)
    ? { aspect:photo.aspect, from:model.grip, to:model.destination } : undefined;
  const mismatch=review && travel ? goalTravelIssue(witnesses,mirrored,{...review,travel}) : undefined;
  const canReview=!!(travel && !mismatch && report && validEdge && rectReady && report.ratio>0 && report.slip!==null &&
    report.paperRatio>0 && report.distinct && (!visibility || (visibility.hidden>0 && visibility.visible>0)));
  function revise(change:Partial<GoalReview>) {
    if(review) onChange({...review,...change,checked:false});
  }
  return <details open={review ? true : undefined} className="space-y-1 rounded border border-[var(--border-subtle)] p-2" data-testid="contact-goal">
    <summary className="cursor-pointer text-teal-400">比对写实目标帧 · 仅在本机</summary>
    <p>选同机位 PNG，勿用灰模或深度图。这里只存图像摘要与标点，不设为尾帧、不烘焙、不上传。导出仍须单独确认。</p>
    <input className="block w-full" type="file" accept=".png,image/png" aria-label="选择本地同机位目标图"
      onChange={event=>{const file=event.currentTarget.files?.[0];event.currentTarget.value="";if(file) void open(Promise.resolve(file));}} />
    {choices.map((c,i)=><button key={c.mediaSha256} type="button" className={btn}
      onClick={()=>void open(candidate(projectId,c.mediaPath),c.mediaSha256)}>本镜尾图 {i+1} · {c.mediaSha256.slice(0,8)}</button>)}
    {message && <p role="status">{message}</p>}
    {review && <div>目标 {review.sha256.slice(0,12)} · {!pair && "请重选原图核对 · "}
      <button type="button" className={btn} onClick={()=>{counter.current++;setMessage("");setPhoto(undefined);onChange();}}>移除目标对照</button>
    </div>}
    {pair && photo && review && <>
      {paperMark && origin && !sourcePaper && <button className={btn} type="button"
        onClick={()=>{revise({sourcePaper:paperMark});setMix(100);}}>沿用上方底片的红色纸角</button>}
      <p>首帧与目标图不作自动平移。先找固定书脊和页角，用滑杆核对重影。</p>
      <label className="flex items-center">底片
        <input type="range" min={0} max={100} value={mix} aria-label="原片和目标图叠合比"
          className="min-w-0 flex-1" onChange={e=>setMix(Number(e.target.value))}/>目标 {mix}%
      </label>
      {stats ? <p className={zone && stats.changed>.1?"text-amber-400":""}>
        {zone?"保护区":"全图"}缩图亮度平均差 {stats.mean.toFixed(1)}/255，差值超过 16 的像素 {pct(stats.changed)}。
        {!zone?"请框一处固定区域再判断机位。":stats.texture<.02?"纹理较少，机位无法判断。":
          stats.changed>.1?"疑似机位、物件或照明变化，请复核。":"仍须人工确认机位。"}
      </p>:<p>采样区太小，无法比较亮度。</p>}
      <div className="relative cursor-crosshair select-none" onClick={e=>{
        const p=pointer(e);
        if(!inPicture(p) || !origin) return;
        if(!sourcePaper && mix===0){revise({sourcePaper:p});setMix(100);}
        else if(sourcePaper && mix===100 && points.length<12) revise({points:[...points,p]});
      }}>
        <img src={real} alt="本镜夹持底片" draggable={false} className="block w-full"/>
        <img src={photo.image} alt="同机位目标图" draggable={false}
          className="absolute inset-0 h-full w-full" style={{opacity:mix/100}}/>
        <svg viewBox="0 0 1 1" preserveAspectRatio="none" className="pointer-events-none absolute inset-0 h-full w-full"
          strokeWidth={1.5} fill="none">
          {zone && <rect x={zone[0][0]} y={zone[0][1]} width={zone[1][0]-zone[0][0]} height={zone[1][1]-zone[0][1]} stroke="#f0abfc" vectorEffect="non-scaling-stroke"/>}
          {guide && model && <>
            <polyline points={[model.grip,model.destination].map(mark).join(" ")} stroke="#22d3ee" vectorEffect="non-scaling-stroke"/>
            <polygon points={model.paper.map(mark).join(" ")} stroke="#22d3ee" strokeDasharray="4 3" vectorEffect="non-scaling-stroke"/>
            <polyline points={model.retaining.map(mark).join(" ")} stroke="#22d3ee" vectorEffect="non-scaling-stroke"/>
          </>}
          {edgeA && edgeB && <polyline points={[edgeA,edgeB].map(mark).join(" ")} stroke="#fbbf24" vectorEffect="non-scaling-stroke"/>}
          {([[4,8,"#22c55e"],[8,12,"#fb7185"]] as const).filter(([from])=>points.length>from+1).map(([from,to,color])=><polygon key={String(color)}
            points={points.slice(from,to).map(mark).join(" ")} stroke={color} vectorEffect="non-scaling-stroke"/>)}
        </svg>
        {(mix===0?[origin,sourcePaper]:points).map((p,i)=>p && <span key={i} className="absolute rounded-full bg-black/70 px-1 text-[9px] text-white"
          style={{left:pct(p[0]),top:pct(p[1]),transform:"translate(-50%,-50%)"}}>{i+1}</span>)}
      </div>
      <label><input type="checkbox" checked={guide} onChange={e=>setGuide(e.target.checked)}/> 青线为预演夹点行程、压边和纸面预测</label>
      {!origin?<p>先在上方底片标出夹点。</p>:!sourcePaper?
        <p><button className={btn} type="button" onClick={()=>setMix(0)}>切到底片</button> 在 0% 点一处可追踪的纸角，须与夹点区分。</p>:
        <p>请调至 100%。{points.length<12?"点目标图的"+labels[points.length]:"已标完"}。压边两点顺序同底片。后八点可选，整纸含遮住的部分，无法推定请留空。</p>}
      <button type="button" className={btn} disabled={!sourcePaper} onClick={()=>{
        if(points.length) revise({points:points.slice(0,-1)});
        else {revise({sourcePaper:undefined});setMix(0);}
      }}>撤销目标标点</button>
      {report ? <p className={report.ratio<=0 || report.offAxis>.03 || (report.slip??0)>.03 || (report.edge??0)>.03?"text-amber-400":""}>
        夹点沿预演方向位移 {pct(report.ratio)}，{report.ratio<=0?"未向预定方向移动。":""}
        横向偏差 {pct(report.offAxis)}，首尾位置偏差 {pct(report.startDrift)} / {pct(report.endDrift)}。
        纸角沿预演方向位移 {pct(report.paperRatio)}，{report.paperRatio<=0?"纸角没跟上。":""}
        {!report.distinct && "请标清纸角和夹点两个不同的位置。"}手纸位移差 {report.slip===null?"未知":pct(report.slip)}，压边漂移 {report.edge===null || !validEdge?"未知":pct(report.edge)}。偏差以画高为单位，转面、透视与手标误差均会影响结果。
      </p>:<p>位移未知。请在简模夹住且未开始抽取时对照，并保证首尾夹点可见。</p>}
      {visibility?<p>按目标图手标估算，压页遮住 {pct(visibility.hidden/visibility.total)}，指腹挡住 {pct(visibility.finger/visibility.total)}，
        出框 {pct(visibility.clipped/visibility.total)}，可见 {pct(visibility.visible/visibility.total)}。遮住的纸角是假设位置。目标可见面积不能换算实片抽出比例。</p>:
        <p>目标可见面积未知。{points.length===12 && "请确认纸面和指腹四角为顺时针，夹点在两者内且离开压边。"}</p>}
      {mismatch && <p role="alert" className="text-amber-400">{mismatch}</p>}
      <p>核对两帧标点只用于发现异常，夹持是否连续仍需查看中间动作。</p>
      <label className="block"><input type="checkbox" disabled={!canReview} checked={review.checked && canReview}
        onChange={e=>onChange({...review,travel,checked:e.target.checked})}/> 我已核对写实图同机位、纸随手移动且有压页遮挡</label>
    </>}
  </details>;
}
