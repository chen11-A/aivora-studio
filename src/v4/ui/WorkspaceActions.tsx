import { useEffect, useRef, useState } from "react";
import type { DesktopRequest, Snapshot } from "../app/contracts";
import type { RenderPlan } from "../timeline";
import "./workspace-actions.css";
type Place={stage:number;frame:number;selectedClip:string;selectedScene:string;shotView:"cards"|"canvas";zoom:number;normalizeAudio:boolean};
type Source={snapshot:Snapshot;instanceKey?:string};
function key(p:Source){
  return p.instanceKey ? "v4-place:"+JSON.stringify([p.instanceKey,p.snapshot.project.id,p.snapshot.production.activeEpisodeId]):undefined;
}
export function remember(p:Source,plan:RenderPlan,place:Place){
  const k=key(p);
  if(!k)return;
  const span=plan.videoSpans.find(s=>s.outputStartFrame<=place.frame&&s.outputStartFrame+s.outputFrames>place.frame);
  const entry={...place,anchor:span?.clipId,offset:place.frame-(span?.outputStartFrame??0)};
  try{localStorage.setItem(k,JSON.stringify(entry));}catch{/* Optional UI state only. */}
}
export function recall(p:Source,plan:RenderPlan):Place|undefined{
  const k=key(p);
  if(!k)return;
  try{
    const x=JSON.parse(localStorage.getItem(k)??"null") as (Place & {anchor?:string;offset:number})|null;
    if(!x||![0,1,2,3].includes(x.stage)||![1,2,4,8].includes(x.zoom)||!Number.isSafeInteger(x.offset)||x.offset<0)return;
    const span=plan.videoSpans.find(s=>s.clipId===x.anchor);
    const frame=span?span.outputStartFrame+Math.min(span.outputFrames-1,x.offset):0;
    const selectedClip=plan.videoSpans.find(s=>s.clipId===x.selectedClip)?.clipId??span?.clipId??"";
    const selectedScene=p.snapshot.scenes.find(s=>s.id===x.selectedScene&&s.episodeId===p.snapshot.production.activeEpisodeId)?.id??"";
    return {stage:x.stage,selectedScene,selectedClip,frame,zoom:x.zoom,normalizeAudio:x.normalizeAudio===true,shotView:x.shotView==="canvas"?"canvas":"cards"};
  }catch{return;}
}
export function useSettingsFocus(open:boolean){
  useEffect(()=>{
    if(!open)return;
    const from=document.activeElement as HTMLElement|null;
    const modal=document.querySelector<HTMLElement>(".provider-settings[role=dialog]");
    if(!modal)return;
    const items=()=>Array.from(modal.querySelectorAll<HTMLElement>("button,input,select,textarea,a[href],[tabindex]")).filter(e=>e.tabIndex>=0&&!e.matches(":disabled")&&e.getClientRects().length);
    items()[0]?.focus();
    const trap=(e:KeyboardEvent)=>{
      if(e.key!=="Tab")return;
      const all=items(),i=all.indexOf(document.activeElement as HTMLElement);
      if(i<0||(e.shiftKey?i===0:i===all.length-1)){e.preventDefault();all[e.shiftKey?all.length-1:0]?.focus();}
    };
    document.addEventListener("keydown",trap);
    return ()=>{document.removeEventListener("keydown",trap);if(from?.isConnected)from.focus();};
  },[open]);
}
export function WorkspaceActions({snapshot,plan,disabled,act,normalizeAudio,zoom,setZoom,locate,shotName}:{
  snapshot?:Snapshot;plan?:RenderPlan;disabled:boolean;normalizeAudio:boolean;zoom:number;setZoom:(v:number)=>void;
  act:(r:DesktopRequest,msg:string)=>Promise<void>;locate:(id:string,frame:number)=>void;shotName:(id:string)=>string;
}){
  const ref=useRef<HTMLDetailsElement>(null);
  const [episodes,choose]=useState<string[]>([]);
  const scope=snapshot&&{projectId:snapshot.project.id,revision:snapshot.revision};
  const ids=snapshot?.episodes.map(e=>e.id).filter(id=>episodes.includes(id))??[];
  function run(r:DesktopRequest,msg:string){
    if(ref.current) ref.current.open=false;
    void act(r,msg);
  }
  return <details ref={ref} className="workspace-actions" onKeyDown={e=>{
    if(e.key==="Escape"&&ref.current){ref.current.open=false;ref.current.querySelector("summary")?.focus();}
  }}><summary>工程工具</summary>
    <section className="panel" aria-label="工程工具">
      <div className="row">
        {scope&&<button disabled={disabled} onClick={()=>run({kind:"backupProject",...scope},"备份已保存的工程")}>另存完整副本</button>}
        <button disabled={disabled} onClick={()=>run({kind:"restoreProject"},"从备份恢复新副本")}>恢复到新目录</button>
      </div>
      <small>包含项目媒体，不覆盖原件。恢复后请打开新目录。</small>
      {!!plan?.videoSpans.length&&<>
        <label>跳到镜头<select aria-label="跳到镜头" value="" disabled={disabled} onChange={e=>{
          const span=plan.videoSpans.find(s=>s.clipId===e.target.value);
          if(span){locate(span.clipId,span.outputStartFrame);if(ref.current)ref.current.open=false;}
        }}><option value="" disabled>按时间线顺序选择</option>{plan.videoSpans.map((s,i)=>
          <option key={s.clipId} value={s.clipId}>{i+1} · {shotName(s.clipId)}</option>)}</select></label>
        <label>轨道缩放<select value={zoom} onChange={e=>setZoom(Number(e.target.value))}>
          {[1,2,4,8].map(i=><option key={i} value={i}>{i}×</option>)}</select></label>
      </>}
      {scope&&snapshot&&snapshot.episodes.length>1&&<>
        <strong>分集导出与续跑</strong>
        {snapshot.episodes.map(ep=><label key={ep.id}><input type="checkbox" checked={ids.includes(ep.id)}
          onChange={e=>choose(e.target.checked?[...ids,ep.id]:ids.filter(id=>id!==ep.id))}/>{ep.title}</label>)}
        <small>修订 {scope.revision} · {normalizeAudio?"响度归一":"按工程混音"} · 回到同一父目录可复核并续跑，成片需另行审看。</small>
        <button disabled={disabled||!ids.length} onClick={()=>run({kind:"exportSeries",...scope,episodeIds:ids,normalizeAudio},"核对并导出分集")}>按顺序导出 {ids.length} 集</button>
      </>}
    </section>
  </details>;
}
