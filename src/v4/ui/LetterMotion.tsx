import {useState} from "react";
import type {Snapshot} from "../app/contracts";
import type {LetterResponse} from "../app/letter-motion";
import {ticksToSeconds} from "../timeline";

type Props={snapshot:Snapshot;clipId:string;disabled:boolean};
const sec=(n:number)=>n.toFixed(3)+" 秒";
const delta=(n:number)=>(n>=0?"+":"")+sec(n);

export function LetterMotion({snapshot,clipId,disabled}:Props){
  return <Meter key={JSON.stringify([snapshot.project.id,snapshot.revision,clipId])}
    projectId={snapshot.project.id} revision={snapshot.revision} clipId={clipId} disabled={disabled}/>;
}
function Meter({projectId,revision,clipId,disabled}:{projectId:string;revision:number;clipId:string;disabled:boolean}){
  const [result,setResult]=useState<LetterResponse>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  async function measure(){
    if(busy||disabled)return;
    setBusy(true);setError("");setResult(undefined);
    try{
      const r=await window.aivoraV4.request({kind:"letterMotion",projectId,revision,clipId});
      if(r.kind!=="letterMotion"||r.projectId!==projectId||r.revision!==revision||r.clipId!==clipId)
        throw Error("作品、修订或片段不符，请重新测量。");
      setResult(r);
    }catch(e){setError(e instanceof Error?e.message:"无法读取原片。");}
    finally{setBusy(false);}
  }
  return <details>
    <summary>取信镜头 · 原片纸边测量</summary>
    <p>适用于稳定俯拍、深色木桌上向左抽出的亮信纸。请先确认左半画面中下部能看到纸边。镜头移动、反光或手部遮挡可能误判。</p>
    <button type="button" disabled={busy||disabled} onClick={()=>void measure()}>{busy?"正在测量…":"测量已采用原片"}</button>
    {error&&<p role="alert">{error}</p>}
    {result&&<Report data={result}/>}
  </details>;
}
function Report({data:r}:{data:LetterResponse}){
  const m=r.motion, at=(i:number)=>(r.first+i)/r.fps;
  const range=(values:number[])=>values.map(i=>sec(at(i))).join(" 至 ");
  return <div role="status">
    <p>原片 {r.width}×{r.height} · {r.fps.toFixed(3)} fps · 版本 {r.takeId} · SHA256 {r.sha256.slice(0,12)}</p>
    <p>源窗 {sec(ticksToSeconds(r.sourceInTick))} 至 {sec(ticksToSeconds(r.sourceOutTick))}（不含末端），取源帧 {r.first}–{r.last}（从 0 计）。</p>
    {m.status==="unknown"?<p>纸边动作未知。{m.reason}</p>:<>
      <p>纸边左移约 {((m.from-m.to)*r.width/640).toFixed(1)} 原片像素，约占画宽 {((m.from-m.to)/6.4).toFixed(1)}%。</p>
      <p>首次持续左移 {sec(at(m.start))}，停稳 {sec(at(m.stable))}，末段保持 {m.holdFrames} 源帧。</p>
      <p>多阈值范围 · 首动 {range(m.startRange)}，停稳 {range(m.stableRange)}。</p>
      {r.rehearsal&&<p>实测减排练 · 首动 {delta(at(m.start)-r.rehearsal.startSec)}，停稳 {delta(at(m.stable)-r.rehearsal.stopSec)}。</p>}
    </>}
    {r.rehearsal&&<p>排练对应原片 · 开始 {sec(r.rehearsal.startSec)}，结束 {sec(r.rehearsal.stopSec)}。</p>}
    <p>{r.comparisonNote}</p>
    <p>建议观察原片 {r.observeSec.map(sec).join("、")}。只测亮边，不判定抓握或文字可读性，不改选版。</p>
  </div>;
}
