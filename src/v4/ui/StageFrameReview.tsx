import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import { currentDirectorProposal, type DirectorShot } from "../film";
import { adjacentArtCuts } from "../stage/art-continuity";
import { arrivals, supportHands, pullTiming, contactReport, emptyObservation, markerNames, phases, validateObservation, type Mark, type Observation } from "../stage/contact";
import { cutState, type CutState } from "../stage/cut-state";
import { seamNotes } from "../stage/seam-review";
import { findPlan, findReview } from "../stage/studio";
import { ticksToSeconds } from "../timeline";
import { acceptsRender } from "./render-identity";

type Props = {
  snapshot: Snapshot;
  shot: DirectorShot;
  cut: CutState;
  busy: boolean;
  edit(command: RevisionEdit, description: string): void;
};
const markerKeys = Object.keys(markerNames) as Mark[];
function priorFrame(snapshot:Snapshot,shot:DirectorShot) {
  const pairs=adjacentArtCuts(snapshot).filter(({right})=>(right.shotId??right.clipId)===shot.id);
  const pair=pairs[0];
  if (!pair) return;
  if (pairs.length!==1) return {notes:["本镜有多个入点，请在整集接缝中按片段核对。"]};
  const prev=currentDirectorProposal(snapshot.film)?.shots.find(s=>s.id===(pair.left.shotId??pair.left.clipId));
  if (!prev) return {notes:["前段无对应分镜，请先检查时间线来源。"]};
  const notes=seamNotes(snapshot,prev,shot,pair.left.clipId,pair.right.clipId);
  const end=cutState(snapshot,prev).end;
  if (!end || end.source.clipId!==pair.left.clipId) return {notes};
  return {notes,end,title:prev.title};
}
export function StageFrameReview({ snapshot, shot, cut, busy, edit }: Props) {
  const saved = findPlan(snapshot,shot);
  const plan = saved?.basis === cut.basis ? saved.plan : undefined;
  const prior = findReview(snapshot, shot);
  const active = prior?.basis === cut.basis ? prior : undefined;
  const observations = active?.observations ?? [];
  const last = cut.lastFrame!;
  const first = cut.firstFrame!;
  const [frame, setFrame] = useState(last);
  const [record, setRecord] = useState<Observation>();
  const [image, setImage] = useState<string>();
  const [previousImage,setPreviousImage]=useState<string>();
  const seam=useMemo(()=>priorFrame(snapshot,shot),[snapshot,shot]);
  const people=snapshot.film.outline?.entities.filter(e=>e.kind==="character") ?? [];
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [marker, setMarker] = useState<Mark>("spineTop");
  const ticket = useRef(0);
  useLayoutEffect(()=>()=>{ticket.current++;},[]);
  const actual = cut.at(frame);
  const result = contactReport(observations.filter(o => cut.at(o.frame)?.source.clipId === cut.end?.source.clipId), last);
  const select = (n: number) => {
    ticket.current++;
    setRecord(undefined);
    setLoading(false);
    setImage(undefined);
    setPreviousImage(undefined);
    setError("");
    setFrame(Math.min(last, Math.max(first, Math.floor(n))));
  };
  const inspect = async (paired=false) => {
    const current = ++ticket.current;
    setLoading(true);
    setImage(undefined);
    setPreviousImage(undefined);
    setRecord(undefined);
    setError("");
    try {
      async function read(n:number) {
        const result = await window.aivoraV4.request({kind:"frame", projectId:snapshot.project.id, revision:snapshot.revision, frame:n});
        if (result.kind !== "frame" || !acceptsRender(snapshot, result) || result.frame !== n)
          throw Error("当前镜头或修订已变化，请重新取帧");
        return result.url;
      }
      const other=paired && seam?.end ? await read(seam.end.frame) : undefined;
      if (ticket.current !== current) return;
      const url=await read(frame);
      if (ticket.current !== current) return;
      setPreviousImage(other);
      setImage(url);
      setRecord(observations.find(o => o.frame === frame) ?? emptyObservation(frame));
      setMarker("spineTop");
    } catch (e) {
      if (ticket.current === current) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (ticket.current === current) setLoading(false);
    }
  };
  function reading(label: string, key: "length" | "angle" | "crossing", max: number) {
    if (!record) return null;
    return <label className="field">{label}<input type="number" min={0} max={max} step="any" placeholder="未知"
      value={record[key] ?? ""} onChange={e => setRecord({...record, [key]:e.target.value === "" ? null : Number(e.target.value)})}/></label>;
  }
  const safeA = record?.marks.safeA, safeB = record?.marks.safeB;
  const canObserve = actual && !actual.combined && !actual.source.stale && actual.source.takeId && actual.source.sha256;
  return <div className="stack-8">
    {seam && <div className="stack-8" data-testid="stage-seam-notes">
      {seam.end && <strong>对照实际前镜 · {seam.title} → {shot.title}</strong>}
      {seam.notes.map(line=><small key={line}>{line}</small>)}
      <small>先比首帧，再逐帧查是否退回、重夹或换扶。换机位按书页自身方向标点，页宽和页高分别按 1 计。仅作人工核对。</small>
    </div>}
    {plan?.action==="pull" && <p className="hint" data-testid="stage-pull-timing">
      已保存计划为排练假设。以下按人工观察与候选入点比较，负值为提前，正值为延后。
      {pullTiming(observations,cut,plan)}
    </p>}
    {saved && !plan && <small>排练依据已变化，复核并重新保存后才能引用部位和比较时点。</small>}
    {prior && !active && <p className="hint">旧观察已失效。再次记录将以当前裁窗重建，不继承旧标点。历史可用工程撤销恢复。</p>}
    {observations.length > 0 && <div className="row wrap">
      {observations.map(o => <button key={o.frame} onClick={() => select(o.frame)}>第 {o.frame} 帧 · 第 {o.attempt} 次 · {phases[o.phase]}</button>)}
    </div>}
    {observations.some(o => ["grip","pull"].includes(o.phase)) && <p className="hint">
      {result.displacement !== null && result.drift !== null &&
        <>纸角相对书页位移 {result.displacement.toFixed(3)} 页宽 · 夹点相对纸角偏移 {result.drift.toFixed(3)} 页宽高单位 · </>}
      {result.exposed !== null && <>估算外露 {(100*result.exposed).toFixed(1)}% · </>}
      {result.reason || "所标采样符合半张范围。请回看未采样帧、实际遮挡和接缝。"}
    </p>}
    <div className="row wrap">
      <button onClick={() => select(first)}>首个可见帧</button>
      <button disabled={frame <= first} onClick={() => select(frame-1)}>上一帧</button>
      <label className="field">主时间线帧<input data-testid="stage-frame" type="number" min={first} max={last} value={frame} onChange={e => select(Number(e.target.value))}/></label>
      <button disabled={frame >= last} onClick={() => select(frame+1)}>下一帧</button>
      <button onClick={() => select(last)}>末个可见帧</button>
      <button data-testid="stage-inspect" onClick={() => void inspect()} disabled={loading || busy || !actual}>调取本地画面</button>
      {seam?.end && <button data-testid="stage-seam-inspect" onClick={()=>void inspect(true)} disabled={loading || busy || !actual}>
        并看前镜末帧 {seam.end.frame} 与本帧 {frame}
      </button>}
    </div>
    {actual && <small>主帧 {frame} · 源时刻 {ticksToSeconds(actual.sourceTick).toFixed(5)} 秒 · {actual.source.takeId}
      {actual.handle && " · 叠化预滚"}{!canObserve && " · 来源混合或失效，仅可查看"}</small>}
    {error && <p role="alert">{error}</p>}
    {image && record && <div className="stack-8">
      <div style={{display:"grid",gridTemplateColumns:previousImage?"repeat(2,minmax(0,1fr))":"1fr",gap:8,alignItems:"start"}}>
      {previousImage && seam?.end && <div>
        <img src={previousImage} style={{width:"100%",display:"block"}} alt={"前镜末帧 "+seam.end.frame}
          onError={()=>{setPreviousImage(undefined);setError("前镜画面失效，请重新取帧。");}}/>
        <small>前镜 {seam.end.frame} · {seam.end.source.takeId} · 只读{seam.end.combined && " · 混合画面"}</small>
      </div>}
      <div style={{position:"relative", maxWidth:"100%", width:snapshot.timeline.width, margin:"auto", minWidth:0}}>
        <img src={image} alt={"当前剪辑主帧 " + frame} style={{display:"block", width:"100%", height:"auto"}}
          onError={() => { setImage(undefined); setError("本地画面读取失败，请重新取帧。"); }}/>
        <svg data-testid="stage-marks" aria-label="实帧压边、书脊与夹点标记"
          style={{position:"absolute", inset:0, width:"100%", height:"100%", cursor:"crosshair"}}
          viewBox={"0 0 "+snapshot.timeline.width+" "+snapshot.timeline.height}
          onClick={e => {
            if (!canObserve) return;
            const b = e.currentTarget.getBoundingClientRect();
            if (!(b.width && b.height)) return;
            setRecord({...record, marks:{...record.marks, [marker]:[(e.clientX-b.left)/b.width,(e.clientY-b.top)/b.height]}});
            setMarker(markerKeys[markerKeys.indexOf(marker)+1] ?? marker);
          }}>
          {safeA && safeB && <rect x={safeA[0]*snapshot.timeline.width} y={safeA[1]*snapshot.timeline.height}
            width={Math.max(0,safeB[0]-safeA[0])*snapshot.timeline.width} height={Math.max(0,safeB[1]-safeA[1])*snapshot.timeline.height}
            fill="#6accff22" stroke="#6accff" strokeWidth={2}/>}
          {markerKeys.map((key,i) => {
            const pt = record.marks[key];
            if (!pt) return null;
            const scale = Math.max(.5,snapshot.timeline.width/720);
            return <g key={key} transform={"translate("+pt[0]*snapshot.timeline.width+" "+pt[1]*snapshot.timeline.height+") scale("+scale+")"}>
              <circle r={4} stroke="#111" fill={i < 4 ? "#61eaff" : "#ffee66"}/>
              <text x={5} y={-5} fontSize={15} stroke="#111" strokeWidth={3} paintOrder="stroke" fill="white">{i+1}</text>
            </g>;
          })}
        </svg>
      </div>
      </div>
      <p className="hint">只写看见的事实，不借用计划目标。选择标记后在画面点按。书脊和压边四角按纸页自身上下标，随后点纸角、夹点。可另标本帧保护矩形，仅作核对依据。</p>
      <div className="row wrap">
        {markerKeys.map((key,i) => <button key={key} aria-pressed={marker === key} onClick={() => setMarker(key)}>
          {i+1} {markerNames[key]} {record.marks[key] ? "✓" : ""}
        </button>)}
        <button onClick={() => {setRecord({...record,marks:{}}); setMarker("spineTop");}}>清空本帧标记</button>
      </div>
      <div className="welcome-grid">
        <label className="field">实际阶段<select data-testid="stage-phase" value={record.phase}
          onChange={e => setRecord({...record,phase:e.target.value as Observation["phase"]})}>
          {Object.entries(phases).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
        </select></label>
        <label className="field">遮挡情况<select value={record.visibility} onChange={e => setRecord({...record,visibility:e.target.value as Observation["visibility"]})}>
          <option value="unknown">未知</option><option value="clear">可清楚辨认</option><option value="finger">手指遮挡</option>
          <option value="sheet">压页遮挡</option><option value="reflection">反光</option>
        </select></label>
        {plan?.anchor.trim() && <button type="button" data-testid="stage-use-plan-anchor"
          disabled={busy || record.anchor===plan.anchor}
          onClick={()=>setRecord({...record,anchor:plan.anchor})}>
          {record.anchor===plan.anchor ? "与计划标识相同" : "确认实帧为计划部位并填入"} · {plan.anchor}
        </button>}
        <label className="field">实物与部位标识<input data-testid="stage-observed-anchor" placeholder="据实填写，无法确认则留空" value={record.anchor}
          maxLength={300} onChange={e => setRecord({...record,anchor:e.target.value})}/></label>
        <label className="field">第几次尝试<input type="number" min={1} value={record.attempt} onChange={e => setRecord({...record,attempt:Number(e.target.value)})}/></label>
        {reading("纸张全长（相当于几页宽）","length",10)}
        <label className="field">观察笔记（自由描述，不参与部位匹配）<input value={record.note} placeholder="同一压边、抬纸、书页字迹、票号或露字时点" maxLength={500} onChange={e=>setRecord({...record,note:e.target.value})}/></label>
      </div>
      <details data-testid="stage-seam-details"><summary>扶页手与人物入画</summary>
        <p className="hint">扶页手与抽纸手分开记。按人物自身左右，画外或看不清请留待核。松手后回探可在“实际阶段”标记，手离画后仍可标纸角和书页四角。</p>
        <div className="welcome-grid">
          <label className="field">扶页手<select value={record.supportHand??"unknown"} onChange={e=>
            setRecord({...record,supportHand:e.target.value as Observation["supportHand"],supporterId:undefined})}>
            {Object.entries(supportHands).map(([k,v])=><option key={k} value={k}>{v}</option>)}
          </select></label>
          {record.supportHand && !["unknown","none"].includes(record.supportHand) && <label className="field">扶页人
            <select value={record.supporterId??""} onChange={e=>setRecord({...record,supporterId:e.target.value})}>
              <option value="">身份待核</option>
              {people.map(p=><option key={p.id} value={p.id}>{p.name} · {p.id}</option>)}
            </select></label>}
          <label className="field">人物入画<select value={record.arrival??"unknown"} onChange={e=>
            setRecord({...record,arrival:e.target.value as Observation["arrival"],entrantId:undefined,entranceCue:undefined})}>
            {Object.entries(arrivals).map(([k,v])=><option key={k} value={k}>{v}</option>)}
          </select></label>
          {(record.arrival==="present" || record.arrival==="enters") && <>
            <label className="field">入画人物<select value={record.entrantId??""} onChange={e=>setRecord({...record,entrantId:e.target.value,entranceCue:undefined})}>
              <option value="">身份待核</option>
              {people.map(p=><option key={p.id} value={p.id}>{p.name} · {p.id}</option>)}
            </select></label>
            <label className="field">入画动机依据<input value={record.entranceCue??""} maxLength={500}
              placeholder="已见的站位、转头、动作或实听声点" onChange={e=>setRecord({...record,entranceCue:e.target.value})}/></label>
          </>}
        </div>
      </details>
      <details><summary>过门与铃声</summary>
        <div className="welcome-grid">
          <label className="field">门轴（由场外看）<select value={record.hinge} onChange={e=>setRecord({...record,hinge:e.target.value as Observation["hinge"]})}>
            <option value="unknown">未知</option><option value="left">左铰链</option><option value="right">右铰链</option>
          </select></label>
          {reading("实见门角（度）","angle",150)}
          {reading("实见进门阶段（%）","crossing",100)}
          <label className="field">另行实听铃声<select value={record.bell} onChange={e=>setRecord({...record,bell:e.target.value as Observation["bell"]})}>
            <option value="unknown">未听</option><option value="hit">起铃</option><option value="tail">余音</option><option value="none">无</option>
          </select></label>
        </div>
      </details>
      <p className="hint">纸张全长须有可信尺度依据，否则留空。平面估算仅用于人工复核，不能处理弯折或推断藏在页下的部分。保护框不自动修改画面。</p>
      <button data-testid="stage-observe" disabled={busy || !canObserve} onClick={() => {
        try { validateObservation(record); }
        catch (e) { setError(e instanceof Error ? e.message : String(e)); return; }
        edit({type:"editStudio",change:{kind:"observe",shotId:shot.id,basis:cut.basis,observation:record}}, "保存裁后实帧观察");
      }}>记录本帧观察</button>
    </div>}
  </div>;
}

