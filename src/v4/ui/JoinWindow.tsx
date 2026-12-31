import { useState } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import { prepareJoinWindow } from "../production/join-window";
import { replaceWindow, ticksPerFrame, type TimelineClip, type WindowEdit } from "../timeline";

interface Props {
  snapshot: Snapshot;
  shotId: string;
  pair: readonly TimelineClip[];
  disabled: boolean;
  edit(command: RevisionEdit, description: string): void;
}

export function JoinWindow({ snapshot, shotId, pair, disabled, edit }: Props) {
  const [pick, setPick] = useState("");
  const [start, setStart] = useState("0");
  const [checked, check] = useState<string>();
  const [rebind, acceptLayer] = useState<string>();
  const { production: p, assets, timeline } = snapshot;
  const step = ticksPerFrame(timeline.frameRate);
  const selection = p.takeSelections.find(s => s.shotId === shotId);
  const prior = p.takes.find(t => t.id === selection?.takeId);
  const first = pair[0]!, second = pair[1]!;
  const total = pair.reduce((n,c) => n + (c.sourceOutTick-c.sourceInTick)/step, 0);
  const base = first.timelineStartTick / step;
  const choices = p.takes.filter(t => t.shotId === shotId && t.id !== prior?.id);
  const layer = p.episodeOverlays?.find(o => o.episodeId === p.activeEpisodeId);
  const take = choices.find(t => t.id === pick);
  const sha = (id:string) => assets.find(a => a.id === id)?.sha256.slice(0,12);
  let prepared: WindowEdit | undefined;
  let problem = "";
  if (selection?.locked) problem = "镜头已锁定。";
  else if (!prior || !take) problem = "请选择同镜已登记的足长候选。";
  else {
    try {
      const proposal = prepareJoinWindow(snapshot, shotId, take.id, start.trim() ? Number(start) : NaN);
      replaceWindow(timeline, prior, take, assets, proposal);
      prepared = proposal;
    } catch (error) { problem = error instanceof Error ? error.message : String(error); }
  }
  const key = prepared?.join?.basis;
  const ready = !!key && key === checked && (!layer || key === rebind);
  function reset() { check(undefined); acceptLayer(undefined); }
  return <details className="panel" data-testid="join-window">
    <summary>同镜两段合一 · 保声试剪</summary>
    <p>主帧 [{base}, {base+total})，移除第 {second.timelineStartTick/step} 帧前的内切。帧号按项目帧率从零计，终点不含。</p>
    <p className="hint">现画面 {sha(first.assetId)} → {sha(second.assetId)}。保留原声 {sha(first.lockedSource?.assetId??first.assetId)}、镜头长度和两侧剪点。仅本地试剪，可一步撤销。</p>
    <fieldset disabled={disabled || !!selection?.locked}>
      <label className="field">整镜候选
        <select aria-label="整镜候选" value={pick} onChange={e => { setPick(e.target.value); setStart("0"); reset(); }}>
          <option value="">选择单条原速素材</option>
          {choices.map(t => {
            const n = Math.floor((t.sourceOutTick-t.sourceInTick)/step);
            return <option key={t.id} value={t.id} disabled={n<total}>
              {sha(t.assetId)} · 版本 {t.id.slice(0,8)} · {n} 帧{n<total ? "（不足）" : ""}
            </option>;
          })}
        </select>
      </label>
      <label className="field">候选起帧（相对登记入点）
        <input type="number" step={1} min={0} value={start} onChange={e => { setStart(e.target.value); reset(); }}/>
      </label>
      {problem && <p role="status">{problem}</p>}
      {prepared && take && <>
        <p>采用 {sha(take.assetId)} 的连续 [{prepared.sourceStart}, {prepared.sourceStart+total})，1× 原速。此操作不代表声画卡点已通过。</p>
        <label><input type="checkbox" checked={checked===key} onChange={e => check(e.target.checked ? key : undefined)}/>
          已核对素材许可、同一次完整动作、原声与前后剪点，同意替换两段画面。</label>
        {layer && <div>
          {layer.document.clips.map(c => {
            const k = c.keyframes[0]!;
            return <p key={c.id}>V2 静图 {sha(c.assetId)} · 主帧 [{c.timelineStartTick/step}, {c.timelineEndTick/step}) · 原位保留
              {" "}X {Math.floor(k.x*timeline.width/2)*2}，Y {Math.floor(k.y*timeline.height/2)*2}，
              {Math.floor(c.width*timeline.width/2)*2}×{Math.floor(c.height*timeline.height/2)*2}，不透明度 {Math.round(k.opacity*255)}/255</p>;
          })}
          <label><input type="checkbox" checked={rebind===key} onChange={e => acceptLayer(e.target.checked ? key : undefined)}/>
            已核对 V2 的位置和时段，同意原位重新绑定。试剪后还需复看实际遮挡。</label>
        </div>}
      </>}
      <button disabled={!ready} onClick={() => {
        if (!ready || !prepared || !take || disabled || selection?.locked) return;
        if (!window.confirm(`将主帧 [${base}, ${base+total}) 合为单条原速画面并保留原声${layer ? "，原位重绑 V2" : ""}？可一步撤销。`)) return;
        reset();
        edit({ type:"adoptShotTake", takeId:take.id, fixedWindow:true, windowEdit:prepared }, "两段合一并保留原声");
      }}>确认合为一段并保声</button>
    </fieldset>
  </details>;
}
