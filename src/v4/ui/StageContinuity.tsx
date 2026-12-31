import { useState } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import type { DirectorShot } from "../film";
import { artForShot, isLocked } from "../stage/art";
import { cutState, projectedEnd } from "../stage/cut-state";
import { actions, angles, initialRehearsal, localRehearsal, rehearsalState, relations, validateRehearsal, type Action, type Rehearsal } from "../stage/rehearsal";
import { doorwaySource, findPlan, joinIssues, previousShot, shotStudio } from "../stage/studio";
import { rehearsalDirection } from "../stage/direction";
import { ticksPerFrame, ticksToSeconds, TICKS_PER_SECOND } from "../timeline";
import { StageFrameReview } from "./StageFrameReview";
import { ThreePreview } from "./StageView";

interface Props {
  snapshot: Snapshot;
  shots: DirectorShot[];
  busy: boolean;
  edit(command: RevisionEdit, description: string): void;
}
export function StageContinuity(props: Props) {
  const { snapshot, shots } = props;
  const [id, choose] = useState("");
  const [open, setOpen] = useState(false);
  const shot = shots.find(s => s.id === id) ?? shots[0];
  if (!shot) return null;
  return <details data-testid="stage-continuity" className="panel" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>局部排练与裁后实帧核对</summary>
    <label className="field">选择同场镜头<select data-testid="stage-shot" value={shot.id} onChange={e => choose(e.target.value)}>
      {shots.map((s,i) => <option key={s.id} value={s.id}>{i+1} · {s.title}</option>)}
    </select></label>
    {open && <RehearsalEditor key={JSON.stringify([snapshot.project.id, shot.id, snapshot.revision])} {...props} shot={shot} />}
  </details>;
}

function RehearsalEditor({ snapshot, shots, shot, edit, busy }: Props & { shot: DirectorShot }) {
  const cut = cutState(snapshot, shot);
  const saved = findPlan(snapshot, shot);
  const locked = isLocked(snapshot, shot.id);
  const duration = ticksToSeconds(shot.durationTick);
  const step = ticksPerFrame(snapshot.timeline.frameRate);
  const last = Math.ceil(shot.durationTick / step) - 1;
  const [draft, setDraft] = useState<Rehearsal>(() => saved
    ? saved.basis === cut.basis ? saved.plan : { ...saved.plan, sourceMotion: "unknown", permitStack: false }
    : initialRehearsal("pull", duration, ticksToSeconds(step)));
  const [at, setAt] = useState(0);
  const [preview, setPreview] = useState(saved?.basis === cut.basis);
  const selected = (next: Partial<Rehearsal>) => {
    setDraft({ ...draft, permitStack: false, ...next });
    setPreview(false);
  };
  const tick = Math.min(at * step, shot.durationTick - 1);
  const doorway = draft.action === "door" ? doorwaySource(snapshot, shot) : undefined;
  const previous = previousShot(snapshot, shot, draft);
  const prior = previous && findPlan(snapshot, previous);
  const output = shotStudio(snapshot, shot);
  const art = artForShot(snapshot, shot);
  const previewIssues = joinIssues(snapshot, shot, draft, cut);
  const position = rehearsalState(draft, tick, shot.durationTick);
  const actual = projectedEnd(cut, draft, shot.durationTick);
  let invalid = "";
  try { validateRehearsal(draft, shot.durationTick); } catch (err) { invalid = err instanceof Error ? err.message : String(err); }
  if (draft.relation === "threshold" && (!prior || prior.plan.anchor !== draft.anchor))
    invalid = "请核对同集相邻门镜，填入相同门框标识。";
  const measured = !invalid && preview && localRehearsal(shot.sceneId, draft, tick, shot.durationTick);
  function number(label: string, key: "fov"|"angleIn"|"angleOut"|"crossingIn"|"crossingOut"|"startSec"|"stopSec"|"distanceCm"|"touchSec", max: number) {
    return <label className="field">{label}
      <input data-testid={"stage-" + key} type="number" min={0} max={max} step="any" value={draft[key]}
        onChange={e => selected({ [key]: Number(e.target.value) })} /></label>;
  }
  const hand = draft.hand === "left" ? "左" : "右";
  const hasGrip = ["touch", "pull", "release"].includes(draft.action);
  const evidence = cut.end;
  const timeLabel = (s: number) => Math.max(0, Math.min(last, Math.ceil(s*TICKS_PER_SECOND/step)));
  return <div className="stack-8">
    <p>{shot.title} · {duration.toFixed(3)} 秒 · 成片 {snapshot.timeline.width} × {snapshot.timeline.height}
      {saved ? " · 已有排练记录" : " · 尚未保存调度"}</p>
    <small>{art.visualStyle || "请在角色场景页核对美术规范"} · {art.frozen ? "美术已冻结" : "未冻结"}</small>
    <p className="hint">起动和到位节拍来自模板假设，可按本镜修改，不能当作回片实测。开度、站位、纸长和动作时间均为本地假设。此处独立简模不修改场级机位，不自动设置首尾图、不触发生成。</p>
    <div className="welcome-grid">
      <label className="field">局部动作<select data-testid="stage-action" value={draft.action}
        onChange={e => { setDraft(initialRehearsal(e.target.value as Action, duration, ticksToSeconds(step))); setAt(0); setPreview(false); }}>
        {Object.entries(actions).map(([k,v]) => <option key={k} value={k}>{v}</option>)}</select></label>
      <label className="field">剪接关系<select value={draft.relation} onChange={e => selected(e.target.value === "threshold"
        ? { relation: "threshold", fromShot: doorway?.id ?? "" }
        : { relation: e.target.value as Rehearsal["relation"], fromShot: "" })}>
        {Object.entries(relations).filter(([k]) => k !== "threshold" || doorway || draft.relation === k).map(([k,v]) => <option key={k} value={k}>{v}</option>)}</select></label>
      {draft.relation === "threshold" && <p className="hint">前场门镜 · {doorway?.title ?? "待指定"} · {prior?.plan.anchor ?? "请重核"}。排练可参考前镜计划，实际承接还需核对裁后末帧。</p>}
      <label className="field">观察方向<select value={draft.camera} onChange={e => selected({ camera: e.target.value as Rehearsal["camera"] })}>
        {Object.entries(angles).map(([k,v]) => <option key={k} value={k}>{v}</option>)}</select></label>
      {number("垂直视角（度）", "fov", 110)}
      {draft.relation === "resume" && <label className="field">插镜返回点<select value={draft.fromShot} onChange={e => selected({fromShot:e.target.value})}>
        <option value="">选择此前镜头</option>
        {shots.slice(0, shots.indexOf(shot)).map(s => <option value={s.id} key={s.id}>{s.title}</option>)}
      </select></label>}
      <label className="field">实物与部位标识<input data-testid="stage-anchor" value={draft.anchor} maxLength={300} placeholder="如深绿书 36 页 · 左页外沿"
        onChange={e => selected({anchor:e.target.value})}/></label>
      <label className="field">跳时、回接或回拉的原文依据<input value={draft.exception} maxLength={300} onChange={e => selected({exception:e.target.value})}/></label>
      <label className="field">角色用手<select value={draft.hand} onChange={e => selected({hand:e.target.value as Rehearsal["hand"]})}>
        <option value="right">右手</option><option value="left">左手</option>
      </select></label>
      {draft.action === "door" ? <>
        <label className="field">门轴（从场外看）<select data-testid="stage-hinge" value={draft.hinge} onChange={e => selected({hinge:e.target.value as Rehearsal["hinge"]})}>
          <option value="left">左铰链</option><option value="right">右铰链</option></select></label>
        {number("起始门角（度）", "angleIn", 150)}{number("结束门角（度）", "angleOut", 150)}
        {number("进门起点（%）", "crossingIn", 100)}{number("进门终点（%）", "crossingOut", 100)}
        <label className="field">本镜铃声<select value={draft.ring} onChange={e => selected({ring:e.target.value as Rehearsal["ring"]})}>
          <option value="none">无</option><option value="hit">起铃一次</option><option value="tail">延续余音</option></select></label>
      </> : ["turn", "touch", "pull", "release"].includes(draft.action) && <>
        <label className="field">压页外沿（书本自身）<select data-testid="stage-edge" value={draft.edge}
          onChange={e => selected({edge:e.target.value as Rehearsal["edge"]})}>
          <option value="left">左页外沿</option><option value="right">右页外沿</option></select></label>
        {hasGrip && <label className="field">夹点位置（书页自身）
          <select data-testid="stage-grip-end" value={draft.gripEnd ?? ""}
            onChange={e => selected({gripEnd:e.target.value as Rehearsal["gripEnd"]})}>
            <option value="" disabled>未指定（按下端预演）</option>
            <option value="top">上端</option><option value="bottom">下端</option>
          </select></label>}
        {(draft.action === "pull" || draft.action === "release") && number("简模抽出距离（厘米）", "distanceCm", 10.6)}
        {(draft.action === "touch" || draft.action === "pull") && <label className="field">纸角接触方式
          <select data-testid="stage-contact" value={draft.contactMode ?? ""} onChange={e => {
            const mode = e.target.value as Rehearsal["contactMode"] | "";
            selected({ contactMode:mode || undefined, touchSec:mode === "first-touch" ?
              Math.min(.4, draft.startSec / 3) : undefined });
          }}>
            {draft.action === "touch" ? <>
              <option value="">到位时触纸</option><option value="leave-gap">只靠近，末帧留缝</option>
            </> : <>
              <option value="">承接已经触纸的手</option><option value="first-touch">从留缝开始，首次触纸后再夹紧</option>
            </>}
          </select></label>}
        {draft.contactMode === "first-touch" && number("首次触纸（秒）", "touchSec", draft.startSec)}
      </>}
      {number(draft.action === "pull" ? "平抽开始（秒）" : "动作开始（秒）", "startSec", duration)}{number("到位（秒）", "stopSec", duration)}
    </div>
    {draft.contactMode && <small>在相邻两镜分别选留缝、首次触纸。实片应先核翻页仅露纸角、靠近末帧仍留缝。核对松手前，请在平抽镜依次标出入镜留缝、触纸、夹住、平移、停稳，逐次核对同一纸角和指腹。</small>}
    <div className="row wrap">
      <button data-testid="stage-reverse" onClick={() => selected({camera: draft.camera === "back" ? "front" : "back", relation: draft.relation === "threshold" ? "threshold" : "reverse"})}>反打重投影</button>
      {prior && <button onClick={() => {
        const p = prior.plan;
        selected({ hand:p.hand, edge:p.edge, anchor:p.anchor, hinge:p.hinge, angleIn:p.angleOut,
          ...(hasGrip && p.gripEnd ? {gripEnd:p.gripEnd} : {}),
          crossingIn:p.crossingOut, distanceCm:p.distanceCm, ring:p.ring === "hit" ? "tail" : "none" });
      }}>沿用上镜计划位置</button>}
      <button data-testid="stage-rehearse" disabled={!!invalid} onClick={() => setPreview(true)}>本地排练</button>
    </div>
    {invalid && <p role="alert">{invalid}</p>}
    {measured && <>
      <div className="stage-view" style={{height:"clamp(220px, 41vh, 480px)"}} data-testid="stage-local-proxy" data-frame={at}>
        <ThreePreview sample={{ ...measured, frame: at }} aspect={snapshot.timeline.width/snapshot.timeline.height}/>
      </div>
      <div className="row wrap">
        <label className="field">计划帧<input data-testid="stage-time" type="number" min={0} max={last} value={at}
          onChange={e => setAt(Math.min(last, Math.max(0, Math.floor(Number(e.target.value)))))}/></label>
        <input aria-label="逐帧排练" type="range" min={0} max={last} value={at} onChange={e => setAt(Number(e.target.value))}/>
        <button onClick={() => setAt(0)}>起点</button>
        {draft.touchSec !== undefined && <button onClick={() => setAt(timeLabel(draft.touchSec!))}>首次触纸</button>}
        <button onClick={() => setAt(Math.max(0,timeLabel(draft.startSec)-1))}>起动前</button>
        <button onClick={() => setAt(timeLabel(draft.startSec))}>起动</button>
        <button onClick={() => setAt(timeLabel(draft.stopSec))}>到位</button><button onClick={() => setAt(last)}>末帧</button>
      </div>
      <strong>{ticksToSeconds(tick).toFixed(3)} 秒 · {position.phase} · {hand}手 · {angles[draft.camera]}
        {draft.action === "door" ? " · " + position.angle.toFixed(1) + "° · 已过槛 " + position.crossing.toFixed(1) + "%" :
          ["pull", "release"].includes(draft.action) ? " · 移动 " + position.distance.toFixed(2) + " cm · 简模露出 " + position.exposed.toFixed(2) + " / 12 cm" : ""}
      </strong>
      <p className="hint">屏幕左右随相机改变，角色手别与物件方位独立。纸长 12 厘米为假设。计划覆盖的最后一帧可能早于连续动作终点。图中代理不能证明遮挡、握姿或反光。</p>
    </>}
    <details>
      <summary>登记原片运动和执行者</summary>
      <label className="field">原片已有运动<select value={draft.sourceMotion} onChange={e => selected({sourceMotion:e.target.value as Rehearsal["sourceMotion"]})}>
        <option value="unknown">待核实</option><option value="still">确认静止</option><option value="moving">已有运镜</option></select></label>
      <label className="field">执行者<select value={draft.executor} onChange={e => selected({executor:e.target.value as Rehearsal["executor"]})}>
        <option value="keep">保留原片，不追加生成运镜</option><option value="model">生成端按分镜运镜</option>
        <option value="post">留待后期，不追加生成运镜</option></select></label>
      {draft.sourceMotion === "moving" && draft.executor !== "keep" && <label className="row">
        <input type="checkbox" checked={draft.permitStack} disabled={!cut.end?.source.sha256}
          onChange={e => selected({permitStack:e.target.checked})}/>允许为本次选版和裁窗额外叠加运动
      </label>}
      <p className="hint">登记只约束生成端的运镜文字。没有新增后期效果。改裁、换片或改机位须重新审批。</p>
    </details>
    <section data-testid="stage-issues" className="stack-8">
      {saved && output.issues.map((message,i) => <small role="alert" key={i}>保存版 · {message}</small>)}
      {saved && !output.issues.length && <small>已保存的排练将写入视频动作说明。简模留在本机，动作是否达标仍需看片。{rehearsalDirection(saved.plan)}</small>}
      {previewIssues.map((message,i) => <small key={i}>草案 · {message}</small>)}
      <div className="row wrap">
        <button data-testid="stage-save" className="primary" disabled={busy || locked || !measured}
          onClick={() => edit({type:"editStudio", change:{kind:"plan", shotId:shot.id, plan:draft, basis:cut.basis}}, "保存局部排练与动作依据")}>
          保存排练与接续要求
        </button>
        {saved && <button disabled={busy || locked} onClick={() => {
          if (window.confirm("撤回本镜局部排练及运动要求，恢复导演计划？实帧观察保留。"))
            edit({type:"editStudio", change:{kind:"plan", shotId:shot.id, plan:null, basis:cut.basis}}, "撤回局部排练");
        }}>撤回排练</button>}
      </div>
    </section>
    <section data-testid="stage-cut" className="stack-8">
      <strong>实际剪辑与人工观察</strong>
      {evidence ? <>
        <small>最后可见主帧 {evidence.frame} · 文件源时刻 {ticksToSeconds(evidence.sourceTick).toFixed(4)} 秒
          · {evidence.source.takeId ?? "无候选"} · SHA256 {evidence.source.sha256?.slice(0,12)}
          {evidence.combined && " · 叠化混合，需另核"}{evidence.source.retime?.kind === "hold" && " · 定格"}</small>
        {actual && !invalid && <small>以候选入点为零的时钟对照 {ticksToSeconds(actual.t).toFixed(4)} 秒 · 简模推算 {actual.sample.phase} ·
          {actual.marginSec < 0 ? "距到位还差 " + (-actual.marginSec).toFixed(3) + " 秒" : "到位后 " + actual.marginSec.toFixed(3) + " 秒"}。仅作排练对照。</small>}
        <StageFrameReview snapshot={snapshot} shot={shot} cut={cut} busy={busy} edit={edit}/>
      </> : <small>本镜没有可识别的当前剪辑。可先排练，不推断回片姿态。</small>}
    </section>
  </div>;
}

