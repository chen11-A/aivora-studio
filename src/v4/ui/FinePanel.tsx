import {HandoffEditor} from "./HandoffEditor";
import {PropContinuity} from "./PropContinuity";
import {useRef,useState} from "react";
import type {Snapshot,DesktopRequest} from "../app/contracts";
import type {FineRequest,FineInspection,FineQuote,FineArchive,FinePreview,FineFeedback} from "../app/fine-contract";
import {finePairs,fineBrief} from "../app/fine-sources";

type Props={snapshot:Snapshot;busy:boolean;act:(r:DesktopRequest,label:string)=>void};
const usd=(m:number)=>"$"+(m/1e6).toFixed(6);
export function FinePanel(props:Props){
  const [open,setOpen]=useState(false);
  return <details className="panel" onToggle={e=>setOpen(e.currentTarget.open)} data-testid="fine-panel">
    <summary>AI 导演精剪 · 相邻两镜</summary>
    {open&&<PairPicker {...props}/>}
  </details>;
}
function PairPicker(props:Props){
  const pairs=finePairs(props.snapshot);
  const [index,setIndex]=useState(()=>Math.max(0,pairs.findIndex(pair=>!pair.problem)));
  const [running,setRunning]=useState(false);
  const pair=pairs[index];
  if(!pair)return <p>请先采用本集导演计划，至少需要两镜。</p>;
  const warnings=fineBrief(props.snapshot,pair).warnings;
  return <div className="stack-8">
    <p className="hint">审片用两条原始回片。本机连看优先用前镜的时间线选版，后镜等长试排。试剪不替换现有时间线。</p>
    <label>连续镜头 <select value={index} disabled={running||props.busy} onChange={e=>setIndex(Number(e.target.value))}>
      {pairs.map((p,i)=><option key={p.current.shot.id} value={i}>{p.label}{p.problem?" · 缺原片或待核":""}</option>)}
    </select></label>
    <details><summary>调度、美术与可剪范围</summary>
      {pairs.map((p,i)=><p key={i}>{p.label} · {p.problem||"两条原片可核对"}</p>)}
      {warnings.map((w,i)=><p key={i}>{w}</p>)}
    </details>
    <PropContinuity snapshot={props.snapshot} shotId={pair.current.shot.id}/>
    {pair.problem?<p role="status">{pair.problem}。可先在场次 3D 调度中排练，缺镜不能跳接。</p>:
      <Session key={JSON.stringify([props.snapshot.project.id,props.snapshot.revision,pair.current.shot.id])} {...props} shotId={pair.current.shot.id} running={running} lock={setRunning}/>}
  </div>;
}
function Session({snapshot,shotId,act,running,lock,busy}:Props&{shotId:string;running:boolean;lock:(b:boolean)=>void}){
  const [inspection,setInspection]=useState<FineInspection>();
  const [bill,setBill]=useState<FineQuote>();
  const [archive,setArchive]=useState<FineArchive>();
  const [preview,setPreview]=useState<FinePreview>();
  const viewer=useRef<HTMLVideoElement>(null);
  const [reviewed,setReviewed]=useState(false);
  const [approved,setApproved]=useState(false);
  const [message,setMessage]=useState("");
  const [attribute,attributeSet]=useState<FineFeedback["attribute"]>("动作");
  const [note,setNote]=useState("");
  const disabled=running||busy;
  const base={kind:"directorCut" as const,projectId:snapshot.project.id,revision:snapshot.revision,shotId};
  const basis=inspection?.basis??"";
  const run=async(r:FineRequest)=>{
    if(disabled)return;
    if(r.action!=="feedback"&&r.action!=="quote")setPreview(undefined);
    lock(true);setReviewed(false);setMessage("");setBill(undefined);setApproved(false);
    try{
      let result=await window.aivoraV4.request(r);
      if(result.kind==="fineOpinion"){
        setPreview(undefined);
        setArchive(result.archive);
        result=await window.aivoraV4.request({...base,action:"render",basis});
      }
      if(result.kind==="fineInspection"){setInspection(result);setArchive(result.archive);setPreview(result.preview);}
      else if(result.kind==="fineQuote")setBill(result);
      else if(result.kind==="fineResult"){setPreview(result.preview);setNote("");}
      else throw Error("未收到本次精剪结果。");
    }catch(error){setMessage(error instanceof Error?error.message:"精剪未完成，请核对任务记录。");}
    finally{lock(false);}
  };
  const feedback=(decision:FineFeedback["decision"])=>preview&&run({...base,action:"feedback",
    basis,local:preview.local,framing:preview.framing,sha256:preview.sha256,attribute,note,decision});
  const opinion=archive?.opinion;
  const latest=preview?.feedback.filter(item=>item.attribute===attribute).at(-1);
  return <div className="stack-8">
    <div className="row wrap">
      <button type="button" disabled={disabled} onClick={()=>run({...base,action:"inspect"})}>读取原片与声窗</button>
      {inspection&&!bill&&!inspection.handoff?.draft&&<button type="button" disabled={disabled} onClick={()=>run({...base,action:"baseline",basis})}>本机运动与声音试剪 · 不外发</button>}
      {inspection&&!archive&&!bill&&<button type="button" disabled={disabled} onClick={()=>run({...base,action:"quote",basis})}>核对 GPT 精剪费用</button>}
      {archive&&(!preview||preview.local)&&<button type="button" disabled={disabled} onClick={()=>run({...base,action:"render",basis})}>按原意见本地试剪</button>}
    </div>
    {running&&<p role="status">正在处理，请勿重复提交…</p>}
    {message&&<p role="alert">{message}</p>}
    {inspection&&<>
      <strong>实际连看与原声接缝</strong>
      <p>{inspection.leadNote}</p>
      {inspection.seam.map((n,i)=><p className="hint" key={i}>{n}</p>)}
      {inspection.handoff&&!bill&&<HandoffEditor key={inspection.handoff.url} input={inspection.handoff}
        disabled={disabled} invalidate={()=>{setReviewed(false);if(preview?.framing)setPreview(undefined);}} rendered={preview?.framing} render={framing=>run({...base,action:"handoff",basis,framing})}/>}
    </>}
    {inspection&&<details><summary>查看 12 张原片送审画面及本地声音估计</summary>
      {inspection.sources.map((s,i)=><div key={s.sha256}>
        <p>{s.title} · {s.frames} 帧 · {s.fps} fps · 有声估计 {s.speechStart===null?"待核":s.speechStart+" 至 "+s.speechEnd+" 帧（不含末端）"} · {s.sha256.slice(0,12)}</p>
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(145px,1fr))",gap:8}}>
          {inspection.images.filter(img=>img.source===i).map(img=><div key={img.id}>
            <img src={img.url} alt={img.id} style={{width:"100%"}}/><small>{img.id}</small>
          </div>)}
        </div>
      </div>)}
      <p>声窗为能量估计，不能证明对白或口型。只发送静帧、镜头资料和时点，不传音频。</p>
    </details>}
    {bill&&<div className="stack-8">
      <p>OpenAI · {bill.account} · {bill.model} · 12 张图和以下文字</p>
      <p>新增本地上限 {usd(bill.cost)}，保留 {bill.count} 笔预占 {usd(bill.old)}，合计 {usd(bill.total)}。可能扣实付，供应商未承诺硬封顶。</p>
      <details><summary>审片文字与核价编号</summary><p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{bill.prompt}</p><small>{bill.requestId}</small></details>
      <label><input type="checkbox" checked={approved} onChange={e=>setApproved(e.target.checked)}/> 同意发送这两镜的抽帧和文字，保留原单且只执行一次</label>
      <button type="button" disabled={disabled||!approved} onClick={()=>run({...base,action:"confirm",consent:true,basis,
        digest:bill.digest,limit:bill.total})}>提交 GPT 审片并自动精剪</button>
      <button type="button" disabled={disabled} onClick={()=>{setBill(undefined);setApproved(false);}}>取消本次核价</button>
    </div>}
    {archive&&opinion&&!preview?.local&&<div>
      <strong>{archive.model} · {opinion.transfer?"保留时序，调整取景":opinion.strategy==="keep"?"保留原剪":opinion.strategy==="missing"?"缺必要素材":"建议重排"}</strong>
      {opinion.transfer&&<p>道具疑点 · {opinion.transfer.risk} · {opinion.transfer.riskDescription}</p>}
      <p>{opinion.issue}</p><p>{opinion.edit}</p>
      <details><summary>画面事实、连续性与未解决项</summary>
        {opinion.observations.map((o,i)=><p key={i}>{o.frameId} · {o.fact}</p>)}
        <p>{opinion.continuity}</p><p>{opinion.unresolved}</p>
        <small>核价单 {archive.requestId.slice(0,16)}，抽帧间的动作需实片核对。</small>
      </details>
    </div>}
    {preview&&<>
      <strong>{preview.framing?(preview.local?"本机保声取景":"GPT 建议 · 本镜原速取景"):
        preview.local?"本机对照 · 运动与声音估计，未使用模型意见":"GPT 看片建议 · 自动精剪"}</strong>
      {!preview.local&&preview.notes.filter(n=>n.startsWith("原建议")).map(n=><p role="status" key={n}>{n}</p>)}
      <video data-testid="fine-output" ref={viewer} key={preview.url} controls src={preview.url} style={{width:"100%",maxHeight:"52vh",background:"#111"}}/>
      <div className="row wrap">
        <button type="button" onClick={()=>{
          if(!viewer.current||!inspection)return;
          const lead=inspection.sources[0]!;
          viewer.current.currentTime=Math.max(0,lead.frames/lead.fps-1);
          void viewer.current.play().catch(()=>setMessage("请在播放器中点播放。"));
        }}>从接缝前一秒复听</button>
        <small>{preview.leadNote}</small>
      </div>
      {preview.notes.filter(n=>n.startsWith("试剪接缝")||n.startsWith("近景放大")||n.startsWith("原片第")).map(n=><p className="hint" key={n}>{n}</p>)}
      <p>只把后镜加入候选，原有选版保留。要保留现有素材原声，请在剪辑页使用「原速选段 · 保声换画」。</p>
      <details><summary>画面与声音来源 · 零基帧，右端不含</summary>
        {preview.mapping.video.map((v,i)=><p key={i}>{v.role==="reaction"?"反应":v.role==="dialogue"?"对白":"动作"} · {v.source?"本":"前"}镜 {v.start}–{v.end} → 输出 {v.outputStartFrame}–{v.outputEndFrame} {v.crop&&"取景 "+[v.crop.x,v.crop.y,v.crop.width,v.crop.height].join(", ")} {v.reuseReason}</p>)}
        {preview.mapping.audio.map((a,i)=><p key={i}>原声 {a.start}–{a.end} → 48 kHz 采样 {a.outputStartSample}–{a.outputEndSample}</p>)}
        {preview.notes.map((n,i)=><small key={i}>{n}<br/></small>)}
      </details>
      {preview.framing&&!preview.added&&<label><input type="checkbox" checked={reviewed}
        onChange={e=>setReviewed(e.target.checked)}/> 已看片核对两件事 · 接触到承接连续可见，物件和原声能接上</label>}
      <button type="button" disabled={disabled||preview.added||!!preview.framing&&!reviewed} onClick={()=>act({...base,action:"add",basis,local:preview.local,framing:preview.framing,reviewed:reviewed?true:undefined,sha256:preview.sha256},"精剪加入候选")}>{preview.added?"已在候选中":"把精剪加入本镜候选"}</button>
      <details><summary>本版取舍记录 · 仅本工程</summary>
        <select value={attribute} aria-label="取舍维度" onChange={e=>attributeSet(e.target.value as FineFeedback["attribute"])}>
          {["节奏","动作","声音","物件","美术"].map(a=><option key={a}>{a}</option>)}
        </select>
        <p>{latest&&latest.decision!=="withdraw"?(latest.decision==="retain"?"可保留":"需修正")+" · "+latest.note:"尚无生效意见"}</p>
        <textarea placeholder="写下具体帧或可见问题。撤回时注明原因。" value={note} maxLength={400} onChange={e=>setNote(e.target.value)}/>
        <div className="row wrap">
          <button disabled={disabled||!note.trim()} onClick={()=>feedback("retain")}>此项可保留</button>
          <button disabled={disabled||!note.trim()} onClick={()=>feedback("reject")}>此项需修正</button>
          <button disabled={disabled||!note.trim()||!latest||latest.decision==="withdraw"} onClick={()=>feedback("withdraw")}>撤回此项意见</button>
        </div>
        <p>仅记录这次取舍，不代表采用整条素材，也不改变其他作品。</p>
        {preview.feedback.map((item,i)=><small key={i}>{item.attribute} · {item.decision==="withdraw"?"撤回":item.decision==="retain"?"可保留":"需修正"} · {item.note}<br/></small>)}
      </details>
    </>}
  </div>;
}
