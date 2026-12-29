import { useMemo, useState } from "react";
import { frameToTick, ticksToSeconds, type RenderPlan, type TimelineDocument } from "../timeline";
import { currentDirectorProposal } from "../film";
import type { RevisionEdit, Snapshot } from "../app/contracts";

type Clip = TimelineDocument["tracks"][number]["clips"][number];
type Props = {
  snapshot: Snapshot; clips: readonly Clip[]; plan: RenderPlan;
  shotName(id: string): string; selectedClip: string; setSelectedClip(id: string): void;
  frame: number; setFrame(frame: number): void; scrub(frame: number): void; seek(frame: number): Promise<void>;
  preview?: { url: string; frame?: number }; rendering: string;
  edit(edit: RevisionEdit, description: string): void;
  render(kind: "preview" | "export"): Promise<void>; cancel(): void; busy: boolean; frameTick: number;
};

export function Editor(props: Props) {
  const { clips, plan, snapshot, frameTick, frame } = props;
  const [trimDraft, setTrimDraft] = useState<{ id: string; revision: number; start: string; end: string }>();
  const selected = clips.find(clip => clip.id === props.selectedClip) ?? clips[0];
  const duration = ticksToSeconds(plan.totalTicks);
  const cursorPct = plan.totalFrames ? (frame + 0.5) / plan.totalFrames * 100 : 0;
  const sourceLabel = selected ? snapshot.assets.find(a => a.id === selected.assetId)?.name : undefined;
  const trimmedStart = selected?.sourceInTick ?? 0;
  const trimmedEnd = selected?.sourceOutTick ?? 0;
  const draft = trimDraft?.id === selected?.id && trimDraft?.revision === snapshot.revision
    ? trimDraft : undefined;
  const start = draft?.start ?? String(trimmedStart / frameTick);
  const end = draft?.end ?? String(trimmedEnd / frameTick);
  const setDraft = (key: "start" | "end", value: string) => {
    if (selected) setTrimDraft({ id: selected.id, revision: snapshot.revision, start, end, [key]: value });
  };
  const validTrim = start.trim() !== "" && end.trim() !== "" && Number.isSafeInteger(Number(start)) &&
    Number.isSafeInteger(Number(end)) && Number(start) >= 0 && Number(end) > Number(start) &&
    (Number(start) * frameTick !== trimmedStart || Number(end) * frameTick !== trimmedEnd);
  const selectedIndex = clips.findIndex(clip => clip.id === selected?.id);
  const adoptedPlan = currentDirectorProposal(snapshot.film);
  const coveredShots = adoptedPlan?.shots.filter(shot => clips.some(clip => clip.id === shot.id)).length ?? 0;
  const historicalClips = adoptedPlan ? clips.some(clip => !adoptedPlan.shots.some(shot => shot.id === clip.id)) : false;
  const draftWarning = adoptedPlan && (coveredShots < adoptedPlan.shots.length || historicalClips)
    ? `当前剪辑已采用 ${coveredShots}/${adoptedPlan.shots.length} 个计划镜头${historicalClips ? "，含旧计划视频" : ""}。导出仅包含当前时间线，不代表完整成片。`
    : snapshot.film.adoptedProposalId && !adoptedPlan
      ? "当前剧本已修改，旧剪辑仍可预览和导出，但不是当前剧本的完整成片。" : undefined;
  const markers = useMemo(() => Array.from({ length: 6 }, (_, i) => duration * i / 5), [duration]);
  function move(direction: -1 | 1) {
    const target = selectedIndex + direction;
    if (selectedIndex < 0 || target < 0 || target >= clips.length) return;
    const ids = clips.map(clip => clip.id);
    [ids[target], ids[selectedIndex]] = [ids[selectedIndex]!, ids[target]!];
    props.edit({ type: "reorder", clipIds: ids }, "调整镜头顺序");
  }
  return <section className="editor stage-content">
    <div className="stage-head"><div><p className="eyebrow">04 / EDIT</p><h1>剪辑 <span className="subtle">· 整集</span></h1><p>精确帧预览、非破坏性裁切、单步撤销和实际 MP4。</p></div>
      <div className="row"><button disabled={!!props.rendering || !plan.totalFrames} onClick={() => void props.render("preview")}>预览整集</button>
        <button className="primary" disabled={!!props.rendering || !plan.totalFrames} onClick={() => void props.render("export")}>导出 MP4</button>
        {props.rendering && <button onClick={props.cancel}>取消渲染</button>}</div></div>
    {draftWarning && <p className="hint" role="alert">{draftWarning}</p>}
    <div className="edit-top">
      <section className="panel monitor">
        <div className="viewer">
          {props.preview ? props.preview.frame !== undefined
            ? <img src={props.preview.url} alt="实际解码预览帧" />
            : <video src={props.preview.url} aria-label="整集真实视频预览" controls autoPlay
              onTimeUpdate={event => props.setFrame(Math.min(plan.totalFrames - 1,
                Math.floor(event.currentTarget.currentTime * plan.frameRate.num / plan.frameRate.den)))} />
            : <div className="monitor-empty"><span>▶</span><strong>{plan.totalFrames ? "选择时间位置或生成整集预览" : "尚未采用视频镜头"}</strong><small>不会将静态占位图作为成片。</small></div>}
        </div>
        <div className="transport">
          <span className="timecode">{ticksToSeconds(frameToTick(frame, plan.frameRate)).toFixed(3)} s <small>/ {duration.toFixed(3)} s</small></span>
          <div className="row"><button aria-label="前一帧" disabled={!plan.totalFrames || !!props.rendering || frame === 0} onClick={() => void props.seek(frame - 1)}>◀|</button>
            <button aria-label="定位预览帧" disabled={!plan.totalFrames || !!props.rendering} onClick={() => void props.seek(frame)}>定位帧</button>
            <button aria-label="后一帧" disabled={!plan.totalFrames || !!props.rendering || frame >= plan.totalFrames - 1} onClick={() => void props.seek(frame + 1)}>|▶</button></div>
          <span>{plan.totalFrames ? frame + 1 : 0} / {plan.totalFrames} 帧</span>
        </div>
      </section>
      <aside className="panel inspector"><h2>镜头调整</h2>
        {selected ? <>
          <strong>{props.shotName(selected.id)}</strong><small className="source-name">{sourceLabel}</small>
          <p className="hint">仅修改源区间；原视频不被覆盖。以下以成片帧为单位。</p>
          <label className="field">源起点（帧）<input aria-label="源起点帧" type="number" min="0" step="1" value={start} onChange={e => setDraft("start", e.target.value)} /></label>
          <label className="field">源终点（不含）<input aria-label="源终点帧" type="number" min="1" step="1" value={end} onChange={e => setDraft("end", e.target.value)} /></label>
          <button className="primary" disabled={props.busy || !validTrim} onClick={() => props.edit({
            type: "trim", clipId: selected.id, sourceInTick: Number(start) * frameTick, sourceOutTick: Number(end) * frameTick,
          }, "应用裁切")}>应用裁切</button>
          <div className="row"><button disabled={props.busy || selectedIndex <= 0} onClick={() => move(-1)}>← 前移</button>
            <button disabled={props.busy || selectedIndex >= clips.length - 1} onClick={() => move(1)}>后移 →</button></div>
          <p className="hint">裁切与重排将自动对齐后续镜头，撤销恢复同一份时间线。</p>
        </> : <p className="hint">先在分镜页为镜头采用本地视频。</p>}
      </aside>
    </div>
    <section className="panel timeline"><div className="row between"><h2>时间线</h2><small>{plan.frameRate.num}/{plan.frameRate.den} FPS · {plan.width} × {plan.height}</small></div>
      <div className="timeline-scale" aria-hidden="true">{markers.map((marker, i) => <span key={i}>{marker.toFixed(2)}s</span>)}</div>
      <input aria-label="主时间线播放头" className="playhead-range" type="range" min="0" max={Math.max(0, plan.totalFrames - 1)}
        value={frame} disabled={!plan.totalFrames || !!props.rendering} onChange={event => props.scrub(Number(event.target.value))}
        onPointerUp={event => void props.seek(Number(event.currentTarget.value))}
        onKeyUp={event => void props.seek(Number(event.currentTarget.value))} />
      <div className="track-row"><span className="track-title">V1/A1</span><div className="track" data-testid="timeline-clips">
        {clips.map(clip => <button className={clip.id === selected?.id ? "clip selected" : "clip"} key={clip.id}
          aria-label={`时间线 ${props.shotName(clip.id)}`} style={{
            flexBasis: (clip.sourceOutTick - clip.sourceInTick) / plan.totalTicks * 100 + "%",
          }} onClick={() => { props.setSelectedClip(clip.id); if (!props.rendering) void props.seek(clip.timelineStartTick / frameTick); }}>
          <strong>{props.shotName(clip.id)}</strong><small>{ticksToSeconds(clip.sourceOutTick - clip.sourceInTick).toFixed(3)}s · 本地原声</small>
        </button>)}
        {!!clips.length && <i className="playhead" style={{ left: cursorPct + "%" }} />}
        {!clips.length && <p className="hint">镜头采用后自动生成主轨。</p>}
      </div></div>
    </section>
  </section>;
}
