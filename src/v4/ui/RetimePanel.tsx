import {useState} from "react";
import {videoDurationTick,ticksToSeconds,type VideoRetime,type TimelineClip,type VideoRenderSpan,type FrameRate} from "../timeline";
import type {RevisionEdit} from "../app/contracts";
export function RetimePanel({clip,span,rate,busy,edit,blockedByTransition}:{clip:TimelineClip;span:VideoRenderSpan;rate:FrameRate;busy:boolean;blockedByTransition?:boolean;edit(command:RevisionEdit,description:string):void}){
 const current=clip.retime?.kind==="hold"?"hold":clip.retime?.kind==="speed"&&clip.retime.num*2===clip.retime.den?"0.5":clip.retime?.kind==="speed"&&clip.retime.num===clip.retime.den*2?"2":clip.retime?.kind==="speed"&&clip.retime.num!==clip.retime.den?"custom":"1";
 const [draft,setDraft]=useState<{id:string;mode:string;hold:string;audio:""|"mute"|"replace"}>();
 const state=draft?.id===clip.id?draft:{id:clip.id,mode:current,hold:String(clip.retime?.kind==="hold"?clip.retime.outputFrames:Math.round(rate.num/rate.den)),audio:"" as const};
 const retime:VideoRetime|undefined=state.mode==="custom"?clip.retime:state.mode==="hold"?{kind:"hold",outputFrames:Number(state.hold)}:state.mode==="0.5"?{kind:"speed",num:1,den:2}:state.mode==="2"?{kind:"speed",num:2,den:1}:undefined;
 const requiresAudio=state.mode!=="1"&&(span.nativeAudio?.gain??0)>0;
 let duration:number|undefined;let error="";
 try{duration=videoDurationTick({...clip,retime},rate);}catch(e){error=e instanceof Error?e.message:String(e);}
 const changed=state.mode!==current||(state.mode==="hold"&&Number(state.hold)!==(clip.retime?.kind==="hold"?clip.retime.outputFrames:undefined));
 return <details className="retime-panel"><summary>变速 / 定格</summary>
  <p data-testid="retime-current">当前 {current==="hold"?"定格":current==="custom"&&clip.retime?.kind==="speed"?clip.retime.num/clip.retime.den+"×":current+"×"} · 呈现 {ticksToSeconds(span.timelineEndTick-span.timelineStartTick).toFixed(3)}s</p>
  <label className="field">画面速度<select aria-label="画面变速模式" value={state.mode} onChange={e=>setDraft({...state,mode:e.target.value})}><option value="1">1× 正常</option><option value="0.5">0.5× 慢放</option><option value="2">2× 快放</option><option value="hold">定格源起点</option>{current==="custom"&&<option value="custom" disabled>其它当前速率</option>}</select></label>
  {state.mode==="hold"&&<label className="field">定格呈现帧数<input aria-label="定格呈现帧数" type="number" min="1" step="1" value={state.hold} onChange={e=>setDraft({...state,hold:e.target.value})}/></label>}
  {state.mode==="hold"&&<small>只显示源起点实际帧；若要定格其它源帧，请先调整源起点。</small>}
  {requiresAudio&&<label className="field">原声处理（必须明确选择）<select aria-label="变速原声处理" value={state.audio} onChange={e=>setDraft({...state,audio:e.target.value as typeof state.audio})}><option value="">选择声音处理</option><option value="mute">原声静音</option><option value="replace">由独立音轨替换原声</option></select></label>}
  <p className="hint">不拉伸原声，不做光流插帧。独立音轨仍在原来的绝对时间位置。字幕和 3D 绑定使用同一源帧映射；不支持对已变速片段直接拆分或滚切。</p>
  {blockedByTransition&&<p className="hint">先取消与当前片段相关的入镜或出镜叠化，再改为非线性时序。</p>}
  {duration!==undefined&&<p>预计呈现 {ticksToSeconds(duration).toFixed(3)}s</p>}{error&&<p role="alert">{error}</p>}
  <button disabled={busy||(blockedByTransition&&state.mode!=="1")||!changed||duration===undefined||(requiresAudio&&!state.audio)} onClick={()=>{edit({type:"setRetime",clipId:clip.id,retime,...(requiresAudio&&state.audio?{audioPolicy:state.audio}:{})},"应用变速/定格");setDraft(undefined);}}>应用变速/定格</button>
 </details>;
}
