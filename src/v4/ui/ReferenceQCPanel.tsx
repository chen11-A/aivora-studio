import {useState} from "react";
import {referenceLabel} from "../film";
import type {Snapshot} from "../app/contracts";
import type {ExtraDesktopResponse} from "../app/extra-contracts";
export function ReferenceQCPanel({snapshot,busy}:{snapshot:Snapshot;busy:boolean}){
 const [requireTransparency,setRequireTransparency]=useState(false);
 const [result,setResult]=useState<Extract<ExtraDesktopResponse,{kind:"referenceInspect"}>>();
 const [sheet,setSheet]=useState<Extract<ExtraDesktopResponse,{kind:"referenceSheet"}>>();
 const [running,setRunning]=useState(false);const [message,setMessage]=useState("");
 const [selected,setSelected]=useState<string[]>([]);
 const current=result?.revision===snapshot.revision&&result.projectId===snapshot.project.id?result.inspections:undefined;
 async function check(){
  setRunning(true);setMessage("");setResult(undefined);setSheet(undefined);setSelected([]);
  try{const response=await window.aivoraV4.request({kind:"referenceInspect",projectId:snapshot.project.id,revision:snapshot.revision,requireTransparency});
   if(response.kind==="referenceInspect"){setResult(response);setSelected(response.inspections.filter(item=>item.status==="valid").slice(0,12).map(item=>item.inspectionDigest));setMessage("参考像素检查完成");}
  }catch(e){setMessage(e instanceof Error?e.message:String(e));}finally{setRunning(false);}
 }
 async function exportSheet(){
  setRunning(true);setMessage("");
  try{const response=await window.aivoraV4.request({kind:"referenceSheet",projectId:snapshot.project.id,revision:snapshot.revision,inspectionDigests:selected,requireTransparency});if(response.kind==="referenceSheet"){setSheet(response);setMessage("真实参考接触表已导出");}}
  catch(e){setMessage(e instanceof Error?e.message:String(e));}finally{setRunning(false);}
 }
 return <details className="panel reference-qc-panel"><summary>已采用参考 · 真实像素检查</summary>
  <p className="hint">读取当前已采用参考的实际图片字节和解码 alpha 像素。透明度不等于身份一致，接触表仅供人工对比；未经 VLM 或身份一致性判断，不会改动采用状态。</p>
  <label className="row"><input type="checkbox" aria-label="参考必须具有透明像素" checked={requireTransparency} onChange={e=>{setRequireTransparency(e.target.checked);setResult(undefined);setSheet(undefined);setSelected([]);}}/>本次参考必须具有有效透明像素</label>
  <div className="row"><button disabled={busy||running} onClick={()=>void check()}>检查当前已采用参考</button>{running&&<button onClick={()=>void window.aivoraV4.request({kind:"cancelRender"})}>取消参考检查</button>}</div>
  {message&&<p role="status">{message}</p>}
  {current&&<section data-testid="reference-qc-results"><p>{current.length} 个已采用参考 · 身份一致性未评估</p>{current.map(item=><article className="candidate-row" key={item.candidateId}>
   <div className="row"><input type="checkbox" aria-label={`选择 ${referenceLabel(snapshot.film,snapshot.assets,item)} 参考检查`} disabled={item.status!=="valid"||(!selected.includes(item.inspectionDigest)&&selected.length>=12)} checked={selected.includes(item.inspectionDigest)} onChange={e=>setSelected(old=>e.target.checked?[...old,item.inspectionDigest]:old.filter(id=>id!==item.inspectionDigest))}/><strong>{referenceLabel(snapshot.film,snapshot.assets,item)} · {item.status==="valid"?"像素检查有效":"检查无效"}</strong></div>
   <p>{item.format?.toUpperCase()} {item.width??"—"} × {item.height??"—"} · {item.alpha?.encoding??"无可验证 alpha"}{item.alpha?` · ${item.alpha.decodedBitDepth}-bit alpha`:""}</p>
   {item.alpha&&<p data-testid="alpha-pixels" data-transparent={item.alpha.transparent} data-semitransparent={item.alpha.semitransparent} data-opaque={item.alpha.opaque} data-total={item.alpha.total}>全透明 {item.alpha.transparent} · 半透明 {item.alpha.semitransparent} · 不透明 {item.alpha.opaque} · 共 {item.alpha.total} 像素</p>}
   {item.issues.map((issue,index)=><p role={item.status==="invalid"?"alert":undefined} key={index}>{issue}</p>)}<small>素材 SHA256 {item.sha256}</small>
  </article>)}<button disabled={busy||running||!selected.length} onClick={()=>void exportSheet()}>导出所选有效参考接触表</button></section>}
  {sheet&&<section data-testid="reference-sheet-result"><p>{sheet.sheet.tiles.length} 个实际参考 · {sheet.sheet.path} · {sheet.revision===snapshot.revision?"当前版本":"历史版本"}</p><img className="observation-sheet" alt="真实参考图片接触表" src={sheet.url}/><small>SHA256 {sheet.sheet.sha256} · 未评估多角度身份一致</small></section>}
 </details>;
}
