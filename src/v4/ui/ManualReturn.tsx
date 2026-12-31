import {useState} from "react";
import type {Snapshot} from "../app/contracts";
import {currentDirectorProposal} from "../film";
import {ticksToSeconds} from "../timeline";

export function ManualReturn({snapshot,shotId,disabled,add}:{
  snapshot:Snapshot;shotId:string;disabled:boolean;add:(id:string)=>void;
}){
  const proposal=currentDirectorProposal(snapshot.film);
  const shot=proposal?.shots.find(s=>s.id===shotId);
  const [channel,setChannel]=useState("Flow");
  const [order,setOrder]=useState("");
  const [file,setFile]=useState("");
  const [receipt,setReceipt]=useState("");
  const [review,setReview]=useState("");
  if(!proposal||!shot)return null;
  const videos=snapshot.assets.filter(a=>a.kind==="video");
  const asset=videos.find(a=>a.id===file);
  const ticket=JSON.stringify({channel,project:snapshot.project.id,episode:snapshot.production.activeEpisodeId,
    script:snapshot.film.scriptRevision,proposal:proposal.id,shotId,seconds:ticksToSeconds(shot.durationTick),
    order:order.trim(),sha256:asset?.sha256});
  const ambiguous=asset && videos.some(a=>a.id!==asset.id && a.name===asset.name);
  const duplicate=asset && snapshot.production.takes.some(t=>t.assetId===asset.id);
  const hasDigest=(value:unknown):value is string=>typeof value==="string" && /^[\da-f]{64}$/i.test(value);
  const ready=hasDigest(asset?.sha256) && !!order.trim() && receipt.trim()===order.trim() && !duplicate;
  return <details><summary>网页手工交接与认领</summary>
    <p>仅核对本机清单。请在服务商页面核对账户、项目、历史指令、首尾图顺序、时长和点数，保留任务号。网页与 API 分开计费，不会自动转发或重试。</p>
    <select aria-label="网页渠道" value={channel} onChange={e=>{setChannel(e.target.value);setOrder("");setFile("");setReceipt("");setReview("");}}>
      {["Flow","即梦","可灵"].map(v=><option key={v}>{v}</option>)}</select>
    <input placeholder="本镜原任务号" value={order} onChange={e=>{setOrder(e.target.value);setReview("");}}/>
    <select aria-label="网页回片" value={file} onChange={e=>{setFile(e.target.value);setReceipt("");setReview("");}}>
      <option value="">先导入，再按摘要选片</option>
      {videos.map(a=><option key={a.id} disabled={!hasDigest(a.sha256)} value={a.id}>{a.name} · {hasDigest(a.sha256)?a.sha256.slice(0,12):"缺少有效摘要，无法认领"}</option>)}</select>
    <input placeholder="回片对应的网页任务号" value={receipt} onChange={e=>{setReceipt(e.target.value);setReview("");}}/>
    <pre style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{ticket}</pre>
    {ambiguous&&<p>存在同名视频，不能按文件名或顺序认领。请逐一核对内容与摘要。</p>}
    {!ready?<p>{duplicate?"该素材已关联候选，请核查归属。":"归属待核，缺号或与原单不一致时禁止认领。"}</p>:
      <label><input type="checkbox" checked={review===ticket} onChange={e=>setReview(e.target.checked?ticket:"")}/>
        已人工核实网页原单、账户、镜头与此文件一致，系统未联网验单</label>}
    <button disabled={disabled||!ready||review!==ticket} onClick={()=>{if(asset&&ready&&review===ticket){setReview("");add(asset.id);}}}>认领为候选，不采用</button>
  </details>;
}
