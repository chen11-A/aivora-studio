import {useMemo, useState} from "react";
import type {Snapshot} from "../app/contracts";
import {compareWindows, markedDraft, observedDrafts, timingRequired, type MarkDraft, type SharedTargets, type TrialRange} from "../production/window-comparison";
import {windowTiming} from "../production/window-timing";
import {ticksPerFrame, TICKS_PER_SECOND, type WindowEdit} from "../timeline";
import {WindowObservation} from "./WindowObservation";

interface Props {
  snapshot:Snapshot;
  range:TrialRange;
  disabled:boolean;
  submit(takeId:string,edit:WindowEdit):void;
}
const signed=(v:number)=>v>0?"+"+v:String(v);
const formatMs=(frame:number,targetSec:number,step:number)=>
  signed(Math.round((frame*step/TICKS_PER_SECOND-targetSec)*1000))+" ms";
const labels={fit:"可试剪",preview:"仅预排",pending:"缺标注",excluded:"不可用",conflict:"无解"};

/** Per-revision drafts. Changing the take never carries a source observation
 * across files; changing timing, source or permission clears both approvals. */
export function WindowComparison({snapshot,range,disabled,submit}:Props) {
  const [pick,select]=useState("");
  const [targets,setTargets]=useState<SharedTargets>({});
  const timing=useMemo(()=>windowTiming(snapshot,range.shotId),[snapshot,range.shotId]);
  const [drafts,setDrafts]=useState<ReadonlyMap<string,MarkDraft>>(()=>observedDrafts(timing));
  const [checked,check]=useState(false),[rebind,acceptLayer]=useState(false);
  const {timeline,assets,production:p}=snapshot;
  const {mode,start,end,shotOffset}=range;
  const join=mode==="join", length=end-start;
  const step=ticksPerFrame(timeline.frameRate);
  const layer=p.episodeOverlays?.find(o=>o.episodeId===p.activeEpisodeId);
  const sha=(id:string)=>assets.find(a=>a.id===id)?.sha256.slice(0,12);
  const {plan}=timing;
  const required=timingRequired(range,timing);
  const trials=useMemo(()=>compareWindows(snapshot,range,timing,targets,drafts),
    [snapshot,range,timing,targets,drafts]);
  const active=trials.find(t=>t.take.id===pick);
  const take=active?.take,edit=active?.edit;
  const d:MarkDraft=drafts.get(pick)??{};
  const ordered=trials.filter(t=>t.edit);
  const previews=trials.filter(t=>t.outcome==="preview");
  const best=ordered[0]??previews[0];
  const blocked=trials.find(t=>t.applyBlocked)?.applyBlocked;
  const nearest=trials.find(t=>t.gap);
  const ready=!blocked&&!!edit&&checked&&(!layer||rebind);
  function reset(){check(false);acceptLayer(false);}
  function choose(id:string){select(id);reset();}
  function update(value:MarkDraft){
    const next={...d,...value};
    if ("id" in value && d.id && (value.id!==d.id || "first" in value)){
      delete next.a; delete next.b;
      if (!("first" in value)) for(const key of ["first","end","pull","held"] as const) delete next[key];
    }
    if (!("source" in value)) delete next.source;
    if (!("reviewedCut" in value)) delete next.reviewedCut;
    setDrafts(new Map(drafts).set(pick,next));reset();
  }
  function target(value:SharedTargets){
    setTargets({...targets,...value});
    setDrafts(new Map(Array.from(drafts,([id,entry])=>{
      const next={...entry};
      delete next.source; delete next.reviewedCut;
      return [id,next] as const;
    })));
    reset();
  }
  function number(key:keyof Omit<MarkDraft,"reviewedCut"|"contact">,label:string,initial?:number){
    return <label className="field">{label}<input aria-label={label} type="number" min={0} step={1}
      value={d[key]??initial??""} onChange={e=>update({[key]:e.target.value})}/></label>;
  }
  const source=active?.source??0;
  const cut=edit?.cut??active?.previewCut;
  const placed=(at:number)=>{
    const delta=at-source;
    return delta+shotOffset+start-(cut&&delta>=cut.at+cut.skip?cut.skip:0);
  };
  const motion=!!(d.pull||d.held||targets.pacing);
  const attempted=motion||d.contact==="reviewed"||!!(d.first||d.id||d.end);
  const stamp=(frame:number,goal:number,sec:number)=>`${frame} 帧（${signed(frame-goal)} 帧，${formatMs(frame,sec,step)}）`;
  const startHint=active?.min===undefined?"源起帧":`源起帧（可选 ${active.min}–${active.max}）`;
  return <fieldset disabled={disabled}>
    <label className="field">{join?"整镜候选":"候选片段"}
      <select aria-label={join?"整镜候选":"候选片段"} value={pick} onChange={e=>choose(e.target.value)}>
        <option value="">选择单条原速素材</option>
        {trials.map(({take:t,available})=><option key={t.id} value={t.id}>
          {assets.find(a=>a.id===t.assetId)?.name??t.id} · {sha(t.assetId)} · {available} 帧 · {t.id.slice(0,8)}
        </option>)}
      </select>
    </label>
    <p className="hint">解锁 {length} 帧。{timing.warning}原速试排不修改工程，先比较连续窗口，不自动变速、定格或换声。</p>
    {plan&&<>
      <p>排练参考 · 首个不早于计划的项目帧。平移 {plan.startSec} 秒（镜内 {plan.pull} 帧），
        停稳 {plan.stopSec} 秒（镜内 {plan.held} 帧）。与原声硬锚分别核算。</p>
      {required&&<label className="field">本次试排方式
        <select aria-label="本次试排方式" value={targets.pacing??""}
          onChange={e=>target({pacing:e.target.value as SharedTargets["pacing"]||undefined})}>
          <option value="">请选择，不默认放宽时点</option>
          <option value="plan">锁定排练时点与已填原声声点</option>
          <option value="natural-review">自然节奏保声试剪，保留已填原声声点，待审</option>
        </select>
      </label>}
    </>}
    {timing.marked.map((mark,i)=><p key={i} className="hint">
      当前剪辑实帧标注 · {mark.takeId} · 第 {mark.attempt.id} 次 ·
      平移 {plan?stamp(mark.pull,plan.pull,plan.startSec):mark.pull}，停稳 {plan?stamp(mark.held,plan.held,plan.stopSec):mark.held}。
      仅首个标注帧，未采样区间未知。{mark.note || "本版唯一可核的尝试会预填，仍须复核。"}
    </p>)}
    {blocked&&<p data-testid="window-readonly" role="status">只读预排，不能应用。{blocked}</p>}
    <details open={!!pick||!!blocked} data-testid="window-ranking">
      <summary>跨候选原速试排 · {ordered.length}/{trials.length} 可试剪{previews.length?` · ${previews.length} 条仅预排`:""}</summary>
      {best?<p>优先核对 {sha(best.take.assetId)}。连续取段优先，其次比较须跳过的帧数。同档仍须人工看片。</p>:
       <p>保留原版。{nearest?`已有量化冲突最小相差 ${nearest.gap} 帧，来自 ${sha(nearest.take.assetId)}。`:"未找到已能直接试剪的取段。"}
         缺标注不能判为动作失败。</p>}
      {trials.map(t=><div key={t.take.id}><small>{labels[t.outcome]} · {sha(t.take.assetId)} · {t.take.id.slice(0,8)}
        · {t.available} 帧 · {t.reason}</small></div>)}
    </details>
    {active&&take&&<>
      <p>候选 {active.available} 帧 · 原文件起点 {take.sourceInTick/step} · {sha(take.assetId)}。每条候选独立标注。</p>
      {!join&&<div className="row wrap">{number("lo","可信段起帧",0)}{number("hi","可信段终点",active.available)}</div>}
      {!targets.pacing&&<label className="field">必须保留的连续表演
        <select value={d.contact??""} onChange={e=>{
          const contact=e.target.value as MarkDraft["contact"];
          update(contact==="reviewed"?{contact}:{contact:contact||undefined,first:"",end:"",pull:"",held:"",id:""});
        }}>
          <option value="">{join?"核对整个连续窗口，不推断动作时刻":"未核实"}</option>
          <option value="reviewed">同一次接触、带动至停稳</option>
          {!join&&<option value="none">无此要求</option>}
        </select>
      </label>}
      {attempted&&<>
        <div className="row wrap">
          <label className="field">尝试标识<input value={d.id??""} onChange={e=>update({id:e.target.value})}/></label>
          {number("first","候选动作起帧")}{number("end","候选动作终点")}
          {number("pull","平移起帧")}{number("held","停稳首帧")}
        </div>
        <small>均按候选登记入点计。动作起帧包含接触，终点不含，须留出停稳帧。更改尝试编号会清空该版动作标注。</small>
      </>}
      <details>
        <summary>对齐原声 · 可选两个声点</summary>
        <small>声音帧相对解锁起点，所有候选共用。对应动作帧按候选单独填写，两点须同时满足。</small>
        {(["a","b"] as const).map((k,i)=><div className="row wrap" key={k}>
          {number(k,`动作 ${i+1}`)}
          <label className="field">声音 {i+1}<input type="number" min={0} step={1} aria-label={`声音 ${i+1}`}
            value={targets[k]??""} onChange={e=>target({[k]:e.target.value})}/></label>
        </div>)}
      </details>
      {active.blockedContinuous&&<details><summary>单窗无解 · 仅试一次内切</summary>
        <p>{active.blockedContinuous}</p>
        <div className="row wrap">{number("at","解锁段内切点")}{number("skip","向后跳过帧数")}</div>
        <label><input type="checkbox" checked={!!d.reviewedCut} onChange={e=>update({reviewedCut:e.target.checked})}/>
          已核对机位、动作方向、遮挡、服装、知情和原声。内切不穿过连续动作。</label>
      </details>}
      {number("source",join?"候选起帧（相对登记入点）":startHint,active.min)}
      {plan&&d.pull&&d.held&&<>
        <p>按{active.source===undefined?"源起帧 0 暂算":"所选源起帧"}，实测相对排练
          · 平移 {stamp(placed(Number(d.pull)),plan.pull,plan.startSec)}
          · 停稳 {stamp(placed(Number(d.held)),plan.held,plan.stopSec)}。
          {targets.pacing==="natural-review"?"仅供待审，不计时点通过。":""}</p>
      </>}
      {!edit&&<p role="status">{active.reason}</p>}
      {edit&&<>
        <p>用候选 {edit.cut?`[${source}, ${source+edit.cut.at}) 和 [${source+edit.cut.at+edit.cut.skip}, ${source+length+edit.cut.skip})`:
          `[${source}, ${source+length})`}，1× 原速。原声锚点 {edit.anchors.filter(a=>!a.event).length} 个。未填写的卡点仍待核实。</p>
        <label><input type="checkbox" checked={checked} onChange={e=>check(e.target.checked)}/>
          已核对素材许可、同一次完整动作、原声与前后剪点。{edit.pacing==="natural-review"?"同意保留自然节奏供复审，未认定达标。":""}</label>
        {layer&&<div>
          {layer.document.clips.map(c=>{
            const k=c.keyframes[0]!;
            return <p key={c.id}>V2 静图 {sha(c.assetId)} · 主帧 [{c.timelineStartTick/step}, {c.timelineEndTick/step}) · 原位保留
              {" "}X {Math.floor(k.x*timeline.width/2)*2}，Y {Math.floor(k.y*timeline.height/2)*2}，
              {Math.floor(c.width*timeline.width/2)*2}×{Math.floor(c.height*timeline.height/2)*2}，不透明度 {Math.round(k.opacity*255)}/255</p>;
          })}
          {!join&&<p>本次解锁范围与 V2 静图没有重叠，保留它的画幅、位置和时段。</p>}
          <label><input type="checkbox" checked={rebind} onChange={e=>acceptLayer(e.target.checked)}/>
            已核对 V2 的位置和时段，同意原位重新绑定。试剪后还需复看实际遮挡。</label>
        </div>}
      </>}
    </>}
    <button disabled={!ready} onClick={()=>{
      if(!ready||!take||!edit||disabled)return;
      const note=edit.pacing==="natural-review"?"自然节奏仅待审。":"";
      if(!window.confirm(`${note}确认用 ${sha(take.assetId)} 原速替换 [${start}, ${end})，保留原声${layer?"并原位重绑 V2":""}？可一步撤销。`))return;
      reset();submit(take.id,edit);
    }}>{join?"确认合为一段并保声":"确认保声换画"}</button>
    {best&&best.take.id!==pick&&<button onClick={()=>choose(best.take.id)}>查看优先窗口</button>}
    {take&&<>
      {timing.marked.filter(m=>m.takeId===take.id&&!m.note).map((m,i)=><button key={i} onClick={()=>update(markedDraft(m))}>
        按本版实帧标注预填第 {m.attempt.id} 次，仍须复核</button>)}
      <WindowObservation key={take.id} snapshot={snapshot} take={take} change={update}/>
    </>}
  </fieldset>;
}
