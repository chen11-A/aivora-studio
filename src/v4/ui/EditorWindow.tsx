import {useMemo,useState} from "react";
import type {RevisionEdit,Snapshot} from "../app/contracts";
import {currentDirectorProposal} from "../film";
import {JoinWindow} from "./JoinWindow";
import {WindowComparison} from "./WindowComparison";
import {findPlan} from "../stage/studio";
import {LetterMotion} from "./LetterMotion";
import {ObservationPanel} from "./ObservationPanel";
import {originalSpan,ticksPerFrame,type VideoRenderSpan} from "../timeline";

interface Props {
  snapshot:Snapshot;
  span:VideoRenderSpan;
  frame:number;
  disabled:boolean;
  edit(edit:RevisionEdit,description:string):void;
}

export function EditorWindow(props:Props) {
  const {snapshot,span,disabled,edit}=props;
  const shotId=span.shotId;
  const shots=currentDirectorProposal(snapshot.film)?.shots;
  const shot=shots?.find(s=>s.id===shotId);
  const pair=snapshot.timeline.tracks.find(t=>t.kind==="video")?.clips.filter(c=>c.shotId===shotId);
  const clips=snapshot.timeline.tracks.find(t=>t.kind==="video")?.clips??[];
  const previous=clips[clips.findIndex(c=>c.id===span.clipId)-1];
  return <>
    {shot && span.takeId && <section className="panel">
      <strong>当前镜 {String(shots!.indexOf(shot)+1).padStart(2,"0")} · {shot.title} · 采用段</strong>
      {findPlan(snapshot,shot)?.plan.action==="pull" && <LetterMotion snapshot={snapshot} clipId={span.clipId} disabled={disabled}/>}
      <ObservationPanel snapshot={snapshot} busy={disabled} choices={[{
        label:"观察本镜采用素材",selection:{purpose:"take-review",takeId:span.takeId}
      },...(previous?.takeId&&previous.shotId&&previous.shotId!==shotId?[{
        label:"连同前镜观察剪点",selection:{purpose:"seam" as const,previousClipId:previous.id,nextClipId:span.clipId}
      }]:[])]}/>
      <small>原片观察不包含剪辑台的叠字与混音，成片需另核。接缝与美术对照见下方时间线。</small>
    </section>}
    {shotId&&pair?.length===2&&<JoinWindow snapshot={snapshot} shotId={shotId} pair={pair} disabled={disabled} edit={edit}/>}
    {shotId&&<SingleWindow key={JSON.stringify([snapshot.project.id,span.clipId,span.outputFrames])}
      {...props} shotId={shotId} base={pair?.[0]?.timelineStartTick??span.timelineStartTick}/>}
  </>;
}

function SingleWindow({snapshot,span,frame,disabled,edit,shotId,base}:Props & {shotId:string;base:number}){
  const {production,timeline,assets}=snapshot;
  const step=ticksPerFrame(timeline.frameRate);
  const prior=production.takes.find(t=>t.id===span.takeId);
  const selected=production.takeSelections.find(t=>t.shotId===shotId);
  const proposal=currentDirectorProposal(snapshot.film);
  const [start,setStart]=useState("0"),[end,setEnd]=useState(String(span.outputFrames));
  const range=useMemo(()=>({mode:"single" as const,shotId,clipId:span.clipId,
    start:start.trim()?Number(start):NaN,end:end.trim()?Number(end):NaN,shotOffset:(span.timelineStartTick-base)/step}),
    [shotId,span.clipId,span.timelineStartTick,base,step,start,end]);
  if(!prior||!proposal||!selected||selected.takeId!==prior.id)return null;
  const current=originalSpan(span);
  const localFrame=frame-span.outputStartFrame;
  return <details className="panel" data-testid="editor-window">
    <summary>原速选段 · 保声换画</summary>
    <p className="hint">按项目帧率计数，零起，终点不含。镜内帧相对当前片段，候选帧相对登记入点。只替换解锁区，邻镜、原声音源、配音和字幕时钟保留。可撤销。</p>
    <p>{span.nativeAudio?.gain?`原声沿用 ${assets.find(a=>a.id===current.assetId)?.name??current.assetId}`:"继续沿用当前声音设置"}。更改解锁区间会清空本次试排草稿。</p>
    <fieldset disabled={disabled} className="row wrap">
      <label className="field">镜内解锁起帧<input type="number" min={0} step={1} value={start} onChange={e=>setStart(e.target.value)}/></label>
      <label className="field">镜内解锁终点<input type="number" min={1} step={1} value={end} onChange={e=>setEnd(e.target.value)}/></label>
      <button onClick={()=>setStart(String(localFrame))}>从播放头开始</button>
      <button onClick={()=>setEnd(String(localFrame+1))}>含播放头这一帧结束</button>
    </fieldset>
    <WindowComparison key={JSON.stringify([snapshot.project.id,snapshot.revision,span.clipId,start,end])}
      snapshot={snapshot} range={range} disabled={disabled}
      submit={(takeId,windowEdit)=>edit({type:"adoptShotTake",takeId,fixedWindow:true,windowEdit},"局部换画并保留原声")}/>
  </details>;
}
