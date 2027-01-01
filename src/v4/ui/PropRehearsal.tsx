import { useEffect, useMemo, useState } from "react";
import type { Snapshot } from "../app/contracts";
import type { DirectorShot, FilmEntity, Grip } from "../film/types";
import { propGeometry, type PropView } from "../stage/prop-geometry";
import { boundWriter, propPlan } from "../stage/prop-rehearsal";
import type { PlannedStageShot, SceneSample, SceneStage } from "../stage/types";
import type { WriterDraft } from "../story/writers-room";
import { ticksPerFrame, ticksToSeconds } from "../timeline";
import { ThreePreview } from "./StageView";

type Input={
  draft:WriterDraft; index:number; sample:SceneSample; range:PlannedStageShot;
  entities:FilmEntity[]; period:number; aspect:number; onSeek(frame:number):void;
  saved?:boolean; refs?:{entityId:string;role:string;sha256:string}[]; note?:string;
};
const views:[PropView,string][]=[["camera","本镜机位"],["above","俯看双手"],["side","侧看交接"],["detail","跟随物件"]];

export function PropRehearsal(props:Input) {
  const {draft,index}=props;
  const plan=useMemo(()=>propPlan(draft,index),[draft,index]);
  const [expanded,setExpanded]=useState(false);
  if (!plan.items.length) return null;
  return <details data-testid="prop-rehearsal" open={expanded} onToggle={e=>setExpanded(e.currentTarget.open)}>
    <summary>手物排练 · {plan.items.map(p=>p.name).join("、")} · {plan.issues.length} 条待核</summary>
    {expanded && <Player {...props} plan={plan}/>}
  </details>;
}

function Player({sample,range,period,aspect,entities,onSeek,saved,refs,note,plan,draft}:Input & {plan:ReturnType<typeof propPlan>}) {
  const frame=(sample.performanceTick-range.performanceInTick)/period;
  const last=(range.performanceOutTick-range.performanceInTick)/period-1;
  const dt=ticksToSeconds(period);
  const [view,setView]=useState<PropView>("camera");
  const [focus,select]=useState("");
  const [playing,play]=useState(false);
  const current=plan.items.find(i=>i.key===focus)??plan.items[0]!;
  const {sample:proxy,issues,hands,projected,placed,blocked}=propGeometry(plan,sample,entities,aspect,frame*dt,view,current.key);
  const stopped=blocked.length>0;
  const seek=(f:number)=>{play(false);onSeek(Math.min(last,Math.max(0,f)));};
  useEffect(()=>{
    if (stopped) {
      if (playing) play(false);
      if (!saved) onSeek(frame);
      return;
    }
    if (!playing) return;
    if (frame>=last) {play(false);return;}
    const timer=window.setTimeout(()=>onSeek(frame+1),dt*1000);
    return ()=>window.clearTimeout(timer);
  },[playing,frame,last,dt,onSeek,stopped,saved]);
  const node=plan.nodes.find(n=>n.start<=frame*dt && n.end>frame*dt);
  const live=placed.some(p=>p.item.key===current.key);
  const moment=(s:number)=>Math.min(last,Math.round(s/dt));
  const work=[plan.shot.location,...plan.shot.cast,...plan.items.filter(i=>!i.provisional).map(i=>i.key)];
  return <section aria-label="逐帧查看持物" data-testid="prop-playback" data-frame={frame} data-shot={range.shotId}>
    <p className="hint">{note} {plan.shot.timing?"按编导动作时间排练，同一节点内的细节为推算。":"本稿没有动作时码，按句试排。"}
      局部简模按场次站位估算身形、手别与尺寸。仅构图和明确的动作文字可用于生成，模型未接收这段动画。</p>
    <div className="row wrap">
      {views.map(([id,label])=><button type="button" key={id} aria-pressed={id===view}
        onClick={()=>setView(id)}>{label}</button>)}
      <select aria-label="手物排练焦点" value={current.key} onChange={e=>select(e.target.value)}>
        {plan.items.map(item=><option key={item.key} value={item.key}>{item.name}{item.provisional?"（拟议）":""}</option>)}
      </select>
    </div>
    {stopped && <p role="alert" data-testid="prop-handoff-stopped">{blocked.join(" ")}</p>}
    <div className="stage-view" style={{height:320}}>
      <ThreePreview sample={{...proxy,frame}} aspect={aspect}/>
      <span className="stage-overlay">{live?views.find(([id])=>id===view)?.[1]:"物件尚未定位"} · 镜内 {frame} / {last} 帧<br/>
        {(frame*dt).toFixed(3)} 秒 · {node?.action??"保持落幅"}</span>
    </div>
    <input aria-label="持物镜内帧" type="range" style={{width:"100%"}} min={0} max={last}
      value={frame} onChange={e=>seek(Number(e.target.value))}/>
    <div className="row wrap">
      {saved && <button type="button" disabled={stopped} onClick={()=>{if (!playing && frame===last) onSeek(0);play(!playing);}}>{playing?"暂停本镜":"播放持物"}</button>}
      <button type="button" onClick={()=>seek(0)}>持物起幅</button>
      <button type="button" disabled={!frame} onClick={()=>seek(frame-1)}>前一帧</button>
      <button type="button" disabled={frame===last} onClick={()=>seek(frame+1)}>后一帧</button>
      <button type="button" onClick={()=>seek(last)}>持物落幅</button>
    </div>
    <div className="row wrap">
      {plan.nodes.map((n,i)=><button type="button" key={i} title={n.action} data-testid={"prop-node-"+i}
        onClick={()=>seek(moment(n.end))}>{n.end.toFixed(2)}s · {n.action}</button>)}
      {!!plan.shot.timing && plan.shot.timing.speechMs>=0 &&
        <button type="button" onClick={()=>seek(moment(plan.shot.timing!.speechMs/1000))}>开口</button>}
    </div>
    {!plan.shot.timing && placed.some(p=>p.item.kind==="parcel" && p.item.holderIn && p.item.holderOut &&
      p.item.holderIn!==p.item.holderOut && ![p.item.holderIn,p.item.holderOut].includes("桌面")) &&
      <p className="hint">无交接时码，试排在镜长 43%–57% 共同托盒，允许有限前倾。核对实片后再决定。</p>}
    <p>{hands.join(" ")||"当前帧缺少手与物件的接触目标。"}</p>
    {frame===0 && placed.map(p=>p.item.entrySupport && <p key={p.item.key} className="hint">
      {p.item.name} · 起持 {p.item.entrySupport.actor} · 上镜落持与本镜“{p.item.entrySupport.clause}”一致，手别待核。
    </p>)}
    {plan.cues.map(c=><p key={c} className="hint">{c}</p>)}
    {placed.filter(p=>p.item.kind==="parcel").map(p=><p key={p.item.key} className="hint">
      {p.item.name} · {plan.gestures.untie?"解绳 "+Math.round(p.untied*100)+"%":"未排解绳"} · {plan.gestures.open?"开盖 "+Math.round(p.open*100)+"%":"未排开盖"}
    </p>)}
    <p className="hint">投影始终按本镜机位核对。转动观察视角不会改变实际机位。中心未被挡住也不能证明接触、可读性或回片一致。</p>
    {projected.map(({key,mark})=><div key={key}>{key} {!mark?.onScreen?"观察点未入画":
      "观察点横向 "+Math.round(mark.x*100)+"% · 纵向 "+Math.round(mark.y*100)+"% · "+(mark.obstruction?"疑被"+mark.obstruction+"挡住":"仍需看实帧")}</div>)}
    <details>
      <summary>造型与参考依据</summary>
      {work.map(name=>{
        const ref=entities.find(e=>e.name===name);
        const look=plan.items.find(p=>p.key===name)?.look || draft.art?.find(a=>a.name===name)?.look;
        const photos=refs?.filter(c=>c.entityId===ref?.id).map(c=>c.role+" "+c.sha256.slice(0,12));
        return <p key={name}>{name} · {look||"未指定定妆文字"} · {photos?.join("、")||"缺已采用图的依据"}</p>;
      })}
      <p className="hint">颜色只用于区别代理。已登记图片不代表已发送或模型遵循。</p>
    </details>
    <ul>{[...new Set([...issues,...plan.issues])].map(t=><li key={t}>{t}</li>)}</ul>
  </section>;
}

// A manual plan without a bound writer may still have beat-level handoffs.
// Local preview only. Do not create a writer entry or guess a speaker from dialogue.
function fromBeats(snapshot:Snapshot,shot:DirectorShot):WriterDraft|undefined {
  const outline=snapshot.film.outline;
  if (!outline) return;
  const beats=outline.beats.filter(b=>shot.beatIds.includes(b.id) && b.sceneId===shot.sceneId);
  const objects=outline.entities.filter(e=>shot.referenceEntityIds.includes(e.id));
  const cast=objects.filter(e=>e.kind==="character").map(e=>e.name);
  const host=(grip:Grip|null|undefined)=>objects.find(e=>e.id===grip?.holderId)?.name??"";
  const side=(grip:Grip|null|undefined)=>grip?({both:"双手",left:"左手",right:"右手"} as const)[grip.hand]:"" as const;
  const props=objects.filter(o=>o.kind==="prop").map(p=>{
    const affected=beats.filter(b=>b.handoff?.propId===p.id);
    const a=affected[0]?.handoff?.before, b=affected.at(-1)?.handoff?.after;
    return {key:p.name,name:p.name,holderIn:host(a),handIn:side(a),stateIn:"",holderOut:host(b),handOut:side(b),stateOut:""};
  });
  if (!props.length) return;
  const action=beats.map(b=>b.mustShowAction || (b.kind==="action"?b.text:"")).filter(Boolean).join("，");
  return {round:2,analysis:[],shots:[{title:shot.title,location:objects.find(e=>e.kind==="location")?.name??"",
    cast,props:props.map(p=>p.name),propCues:props,action,speaker:"",line:"",camera:"",start:"",end:"",
    reveal:"",withhold:"",seconds:ticksToSeconds(shot.durationTick),sourceQuote:"",framing:"medium",focus:"",
    holderIn:props[0]?.holderIn??"",holderOut:props[0]?.holderOut??""}]};
}

export function SavedPropRehearsal({snapshot,sample,world,onSeek,refs,unsaved}:{
  snapshot:Snapshot;sample:SceneSample & {shotId:string};world:SceneStage;onSeek(frame:number):void;
  refs:Input["refs"];unsaved:boolean;
}) {
  const shot=snapshot.film.proposals.find(p=>p.id===snapshot.film.adoptedProposalId)?.shots.find(s=>s.id===sample.shotId);
  const range=world.planning?.shots.find(s=>s.shotId===sample.shotId);
  if (!shot || !range || !snapshot.film.outline) return null;
  let writer;
  try {writer=boundWriter(snapshot,shot);}
  catch {return <p role="alert">原始调度备注无法对应当前拍摄稿，请复核绑定。</p>;}
  const draft=writer?.draft??fromBeats(snapshot,shot);
  if (!draft) return null;
  const period=ticksPerFrame(snapshot.timeline.frameRate);
  const note=(writer?"基于当前采用拍摄稿。":"无对应编剧稿，仅读本镜节拍试排。")+
    (unsaved?"当前调度尚未保存。":"尚需与当前裁后实片比对。");
  return <PropRehearsal key={shot.id} saved draft={draft} index={writer?.index??0} note={note}
    sample={sample} range={range} period={period} entities={snapshot.film.outline.entities} refs={refs}
    aspect={snapshot.timeline.width/snapshot.timeline.height} onSeek={n=>onSeek(range.performanceInTick/period+n)}/>;
}
