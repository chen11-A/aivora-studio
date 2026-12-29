import {useEffect,useState} from "react";
import type {Snapshot} from "../app/contracts";
import type {ExtraDesktopResponse} from "../app/extra-contracts";
import {ticksToSeconds} from "../timeline";
export function VfrPanel({snapshot,busy,normalize}:{snapshot:Snapshot;busy:boolean;normalize(ticket:string,maxGapTick:number):void}){
 const [normalizing,setNormalizing]=useState(false);useEffect(()=>{if(!busy)setNormalizing(false);},[busy]);
 const [response,setResponse]=useState<Extract<ExtraDesktopResponse,{kind:"vfrReview"}>>();const [confirmed,setConfirmed]=useState(false);const [running,setRunning]=useState(false);const [message,setMessage]=useState("");
 const review=response?.projectId===snapshot.project.id&&response.revision===snapshot.revision?response.review:undefined;
 async function inspect(){setRunning(true);setResponse(undefined);setConfirmed(false);setMessage("");try{const result=await window.aivoraV4.request({kind:"inspectVfr",projectId:snapshot.project.id,revision:snapshot.revision});if(result.kind==="vfrReview")setResponse(result);}catch(e){setMessage(e instanceof Error?e.message:String(e));}finally{setRunning(false);}}
 return <details className="panel vfr-panel"><summary>变帧率 VFR 素材（可选工作副本）</summary>
  <p className="hint">普通素材无需转换。先检查实际原始 PTS，确认变帧率及持帧间隔后才生成 CFR 工作副本，原始字节和完整逐帧映射清单保留，不自动采用。</p>
  <div className="row"><button disabled={busy||running} onClick={()=>void inspect()}>检查原始视频帧率</button>{(normalizing||running)&&<button onClick={()=>void window.aivoraV4.request({kind:"cancelRender"})}>取消媒体处理</button>}</div>
  {message&&<p role="alert">{message}</p>}
  {review&&<div data-testid="vfr-review"><strong>{review.name} · {review.variable?"实测变帧率":"实测固定帧率"}</strong><p>{review.sourceFrames} 个源帧 · {review.sourceDurationSeconds.toFixed(3)} 秒 · 最大持帧 {ticksToSeconds(review.maxGapTick).toFixed(4)} 秒 · {review.audio?"含实际音轨":"无音轨"}</p>
  {review.variable?<><p>目标项目帧率 {review.outputRate.num}/{review.outputRate.den} · 预计 {review.outputFrames} 个 CFR 帧。长 PTS 间隔只按原始持帧处理，不凭空补动作。</p>
  <label className="row"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>确认保留原始文件，接受上述实际持帧范围并生成副本</label>
  <button disabled={!confirmed||busy||running} onClick={()=>{setNormalizing(true);normalize(review.ticket,review.maxGapTick);}}>生成 CFR 工作副本</button></>:<p>已是固定帧率，请直接普通导入。</p>}
  <small>原始 SHA256 {review.sha256}</small></div>}
  {snapshot.assets.filter(asset=>asset.provenance?.kind==="vfr-cfr").map(asset=><p key={asset.id} data-testid="vfr-provenance">{asset.name} · 原始 {asset.provenance?.originalRelativePath} · 映射清单 {asset.provenance?.manifestRelativePath}</p>)}
 </details>;
}
