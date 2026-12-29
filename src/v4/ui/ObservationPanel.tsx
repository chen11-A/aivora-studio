import {useState} from "react";
import type {Snapshot} from "../app/contracts";
import type {ExtraDesktopResponse,ObservationSelection} from "../app/extra-contracts";
type Choice={label:string;selection:ObservationSelection};
export function ObservationPanel({snapshot,choices,busy}:{snapshot:Snapshot;choices:Choice[];busy:boolean}){
 const [result,setResult]=useState<Extract<ExtraDesktopResponse,{kind:"observation"}>>();
 const [running,setRunning]=useState(false);const [message,setMessage]=useState("");const [finding,setFinding]=useState("");const [findingKind,setKind]=useState<"fact"|"suggestion">("fact");const [selected,setSelected]=useState<string[]>([]);
 if(!choices.length)return null;
 async function observe(selection:ObservationSelection){
  setRunning(true);setMessage("");setFinding("");setSelected([]);
  try{const response=await window.aivoraV4.request({kind:"observe",projectId:snapshot.project.id,revision:snapshot.revision,selection});
   if(response.kind==="observation"){setResult(response);setMessage("实际观察证据已导出");}
  }catch(error){setMessage(error instanceof Error?error.message:String(error));}finally{setRunning(false);}
 }
 async function record(){
  if(!result)return;setRunning(true);setMessage("");
  try{const response=await window.aivoraV4.request({kind:"recordHumanObservation",projectId:snapshot.project.id,revision:snapshot.revision,observationId:result.observationId,text:finding,frameIds:selected,findingKind});
   if(response.kind==="recordHumanObservation")setMessage(`人工意见已保存 · ${response.record.status==="current"?"当前依据":"历史依据"} · ${response.path}`);
  }catch(error){setMessage(error instanceof Error?error.message:String(error));}finally{setRunning(false);}
 }
 return <details className="observation-panel"><summary>实际帧观察 / 人工反馈</summary>
  <p className="hint">只抽取已选媒体的实际帧和真实 PTS。不会上传给模型、自动断言表演或修改采用结果；静帧不能证明完整动作或声音。</p>
  <div className="row wrap">{choices.map(choice=><button key={choice.label} disabled={busy||running} onClick={()=>void observe(choice.selection)}>{choice.label}</button>)}{running&&<button onClick={()=>void window.aivoraV4.request({kind:"cancelRender"})}>取消观察</button>}</div>
  {message&&<p role="status">{message}</p>}
  {result&&<section data-testid="observation-result"><strong>{result.manifest.frames.length} 个实际帧 · {result.manifest.basis.purpose}</strong><p className="hint">修订 {result.revision}{result.revision===snapshot.revision?"":"（历史证据）"} · 未经模型观测 · {result.directory}</p>
   <img className="observation-sheet" alt="实际媒体接触表" src={result.url}/>
   <div className="row wrap">{result.manifest.frames.map(frame=><label key={frame.id}><input type="checkbox" checked={selected.includes(frame.id)} onChange={e=>setSelected(old=>e.target.checked?[...old,frame.id]:old.filter(id=>id!==frame.id))}/>{frame.id} · {(frame.sourceTick/240000).toFixed(2)}s</label>)}</div>
   <label className="field">人工观察类别<select aria-label="人工观察类别" value={findingKind} onChange={e=>setKind(e.target.value as typeof findingKind)}><option value="fact">实际观察</option><option value="suggestion">创作修改建议</option></select></label>
   <label className="field">人工看片意见<textarea aria-label="人工看片意见" value={finding} onChange={e=>setFinding(e.target.value)} placeholder="请选取能支持此意见的帧"/></label>
   <button disabled={running||busy||!selected.length||!finding.trim()} onClick={()=>void record()}>保存绑定实际帧的人工意见</button>
  </section>}
 </details>;
}

export function ObservationHistory({snapshot}:{snapshot:Snapshot}){
 const [history,setHistory]=useState<Extract<ExtraDesktopResponse,{kind:"observationHistory"}>>();const [error,setError]=useState("");
 const current=history?.projectId===snapshot.project.id&&history.revision===snapshot.revision?history.records:undefined;
 return <details className="panel observation-panel"><summary><span>已保存人工观察</span> / 模型候选</summary><button onClick={()=>{setError("");void window.aivoraV4.request({kind:"listObservations",projectId:snapshot.project.id,revision:snapshot.revision}).then(result=>{if(result.kind==="observationHistory")setHistory(result);}).catch(e=>setError(e instanceof Error?e.message:String(e)));}}>查看已保存观察</button>{current&&<div data-testid="observation-history">{current.length} 条记录{current.map(({manifest,record})=><article className="candidate-row" key={record.recordId}><strong>{record.status==="current"?"当前依据":"历史依据"} · {manifest.basis.purpose} · 修订 {manifest.basis.revision}</strong><p className="hint">{record.observer.kind==="vlm"?`模型候选 · 未人工确认 · ${record.observer.modelVersion}`:"人工记录"}</p>{record.outcome==="no-reportable-findings"&&<p>在已批准静帧中未报告问题，不代表审片通过。</p>}{record.outcome==="insufficient-evidence"&&<p>证据不足，无法判断；需补充证据或人工看片。</p>}{record.findings.map((finding,index)=><p key={index}>{finding.kind==="fact"?(record.observer.kind==="vlm"?"模型观察陈述":"实际观察"):"修改建议"}：{finding.text}（{finding.frameIds.join("、")}）{record.observer.kind==="vlm"&&finding.confidence!==undefined&&<small> · 自报置信度 {Math.round(finding.confidence*100)}%</small>}</p>)}<small>证据 {manifest.evidenceDigest.slice(0,16)} · 不会自动采用或改稿</small></article>)}</div>}{error&&<p role="alert">{error}</p>}</details>;
}
