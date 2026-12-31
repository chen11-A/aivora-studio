import {useState} from "react";
import type {Snapshot} from "../app/contracts";
import type {ExtraDesktopResponse} from "../app/extra-contracts";
import type {RenderPlan} from "../timeline";
import {ticksToSeconds} from "../timeline";
export function StageGuidePanel({snapshot,plan,frame,busy}:{snapshot:Snapshot;plan:RenderPlan;frame:number;busy:boolean}){
 const span=plan.videoSpans.find(item=>frame>=item.outputStartFrame&&frame<item.outputStartFrame+item.outputFrames);
 const [draft,setDraft]=useState<{revision:number;clipId:string;start:string;end:string}>();
 const [result,setResult]=useState<Extract<ExtraDesktopResponse,{kind:"stageGuide"}>>();
 const [running,setRunning]=useState(false);const [message,setMessage]=useState("");
 const current=draft?.revision===snapshot.revision&&draft.clipId===span?.clipId?draft:undefined;
 const start=current?.start??String(span?.outputStartFrame??frame),end=current?.end??String((span?.outputStartFrame??frame)+(span?.outputFrames??0));
 const valid=start.trim()!==""&&end.trim()!==""&&Number.isSafeInteger(Number(start))&&Number.isSafeInteger(Number(end))&&Number(start)>=0&&Number(end)>Number(start)&&Number(end)<=plan.totalFrames;
 const set=(key:"start"|"end",value:string)=>setDraft({revision:snapshot.revision,clipId:span?.clipId??"",start,end,[key]:value});
 async function exportGuide(){
  setRunning(true);setMessage("");
  try{const response=await window.aivoraV4.request({kind:"stageGuide",projectId:snapshot.project.id,revision:snapshot.revision,range:{startFrame:Number(start),endFrame:Number(end)}});
   if(response.kind==="stageGuide"){setResult(response);setMessage("本地指导片已导出");}else if(response.kind==="cancelled")setMessage("未选择输出目录。");
  }catch(error){setMessage(error instanceof Error?error.message:String(error));}finally{setRunning(false);}
 }
 return <details className="panel guide-panel"><summary>本地 3D 指导片（实际媒体）</summary>
  <p className="hint">按成片 {plan.width} × {plan.height} 的比例采样，结束帧不含。仅导出场次线框 MP4、线框首尾图与逐帧清单。独立局部排练、V2 叠层、深度和遮罩不在包内。叠化请分段。未验证模型是否接收或遵循，不能用作真实首尾帧。</p>
  <div className="row wrap"><label className="field">起始主帧<input aria-label="指导片起始主帧" type="number" value={start} onChange={e=>set("start",e.target.value)}/></label><label className="field">结束主帧（不含）<input aria-label="指导片结束主帧" type="number" value={end} onChange={e=>set("end",e.target.value)}/></label><button onClick={()=>setDraft(undefined)}>使用当前镜头</button><button className="primary" disabled={busy||running||!valid} onClick={()=>void exportGuide()}>导出本地 3D 指导片</button>{running&&<button onClick={()=>void window.aivoraV4.request({kind:"cancelRender"})}>取消指导片</button>}</div>
  {message&&<p role="status">{message}</p>}
  {result&&<section data-testid="stage-guide-result"><strong>{result.guide.frameCount} 个实际解码帧 · {ticksToSeconds(result.guide.durationTick).toFixed(3)}s</strong><p className="hint">修订 {result.revision}{result.revision===snapshot.revision?"":"（历史结果）"} · 未验证供应商 · {result.directory}</p>
  <video aria-label="已导出的本地指导片" src={result.url} controls preload="metadata" className="guide-artifact"/><small>依据 {result.guide.basisSha256.slice(0,16)} · 控制片 SHA256 {result.guide.files.control.sha256}</small></section>}
 </details>;
}
