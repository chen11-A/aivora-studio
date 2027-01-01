import {useState} from "react";
import type {Snapshot} from "../app/contracts";
import type {LetterResponse} from "../app/letter-motion";
import {compileTimeline,ticksToSeconds} from "../timeline";
import {trialPlan} from "../app/letter-trial";

type Props={snapshot:Snapshot;clipId:string;disabled:boolean};
const sec=(n:number)=>n.toFixed(3)+" 秒";
const delta=(n:number)=>(n>=0?"+":"")+sec(n);

export function LetterMotion({snapshot,clipId,disabled}:Props){
  return <Meter key={JSON.stringify([snapshot.project.id,snapshot.revision,clipId])}
    snapshot={snapshot} clipId={clipId} disabled={disabled}/>;
}
function Meter({snapshot,clipId,disabled}:Props){
  const projectId=snapshot.project.id,revision=snapshot.revision;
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
    {result?.rehearsal && result.session && result.motion.status==="measured" &&
      <Trial key={result.sha256} snapshot={snapshot} data={result} disabled={disabled||busy}/>}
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

function Trial({snapshot,data,disabled}:{snapshot:Snapshot;data:LetterResponse;disabled:boolean}) {
  const [running,run]=useState(false);
  const [status,setStatus]=useState("");
  const [approved,approve]=useState(false);
  const plan=compileTimeline(snapshot.timeline);
  const span=plan.videoSpans.find(s=>s.clipId===data.clipId);
  if(!span || !data.session) return null;
  let settings;
  try { settings=trialPlan(data,plan.frameRate,span); }
  catch(e){ return <p>{e instanceof Error?e.message:"请复核动作窗。"}</p>; }
  const {mapping,speeds,basis}=settings;
  const trial={session:data.session,clipId:data.clipId,basis};
  async function exportTrial() {
    if(disabled||running||!approved)return;
    run(true);setStatus("正在准备对照文件…");
    try {
      const r=await window.aivoraV4.request({kind:"export",projectId:data.projectId,revision:data.revision,letterTrial:trial});
      if(r.kind==="cancelled"){setStatus("已取消，原片不变。");return;}
      if(r.kind!=="export"||r.projectId!==data.projectId||r.revision!==data.revision)
        throw Error("未能核对当前版本的试剪结果。");
      setStatus("已单独导出整集试剪（未采用） · "+r.path+" · "+ticksToSeconds(r.durationTick).toFixed(3)+
        " 秒 · SHA256 "+r.sha256+(r.qcError?" · 质检提示 "+r.qcError:""));
    }catch(err){setStatus(err instanceof Error?err.message:"试剪失败，请核对原片。");}
    finally{run(false);approve(false);}
  }
  return <div className="stack-8">
    <strong>按排练节拍试剪 · 只导出对照</strong>
    <p>镜内从零计。首动和停稳从所选源窗第 {mapping.sourceStart}、{mapping.sourceStable} 帧映射到成片本镜第 {mapping.outputStart}、{mapping.outputStable} 帧。
      准备、平抽、停留依次为 {speeds.map(v=>v.toFixed(2)+"×").join(" / ")}。</p>
    <p>只在本次导出按原帧取样，可能跳帧或重复帧。保持首末画面、镜长、邻镜、原声和固定叠图。请复看手指接触、纸声和字幕。不会覆盖工程、切换采用版或付费。</p>
    <label><input type="checkbox" checked={approved} disabled={disabled||running} onChange={e=>approve(e.target.checked)}/>
      仅试调本镜画面速度，保持原声</label>
    <button type="button" disabled={!approved||disabled||running} onClick={()=>void exportTrial()}>
      {running?"正在导出试剪…":"另存节拍试剪 MP4"}</button>
    {status&&<p role="status" style={{overflowWrap:"anywhere"}}>{status}</p>}
  </div>;
}
