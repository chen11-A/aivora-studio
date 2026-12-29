import {useState} from "react";
import {isRetimed,type TimelineClip,type VideoRenderSpan} from "../timeline";
import type{RevisionEdit} from "../app/contracts";
export function DissolvePanel({right,left,frameTick,busy,edit}:{right:TimelineClip;left?:VideoRenderSpan;frameTick:number;busy:boolean;edit(command:RevisionEdit,description:string):void}){
 const [draft,setDraft]=useState<{clipId:string;frames:string}>();
 const max=left?Math.min(Math.floor(right.sourceInTick/frameTick),left.outputFrames):0;
 const value=draft?.clipId===right.id?draft.frames:String(right.transitionIn?.frames??Math.max(2,Math.min(6,max)));
 const frames=Number(value),canApply=!!left&&!isRetimed(left.retime)&&!isRetimed(right.retime)&&Number.isSafeInteger(frames)&&frames>=2&&frames<=max;
 return <details className="dissolve-panel"><summary>入镜叠化（前一镜 → 当前镜）</summary>
  <p className="hint">叠化占用前一镜最后的呈现帧，使用当前镜入点之前真实可用且未被采用的画面区间。不会延长成片，也不会提前混入下一镜声音；音频与字幕仍在原切点。</p>
  <p data-testid="dissolve-current">{right.transitionIn?`当前叠化 ${right.transitionIn.frames} 帧`:"当前硬切"} · 可用入点前真实画面 {max} 帧</p>
  {!left?<small>首镜无前一镜。</small>:max<2?<small>先明确裁入当前镜素材至少 2 帧，保留真实预滚画面。</small>:null}
  <label className="field">叠化呈现帧数<input aria-label="叠化呈现帧数" type="number" min="2" max={max} step="1" value={value} onChange={e=>setDraft({clipId:right.id,frames:e.target.value})}/></label>
  <button disabled={busy||!canApply||right.transitionIn?.frames===frames} onClick={()=>{edit({type:"setVideoTransition",rightClipId:right.id,transition:{kind:"dissolve",frames}},"应用入镜叠化");setDraft(undefined);}}>应用入镜叠化</button>
  {right.transitionIn&&<button disabled={busy} onClick={()=>{edit({type:"setVideoTransition",rightClipId:right.id},"取消入镜叠化");setDraft(undefined);}}>取消入镜叠化</button>}
 </details>;
}
