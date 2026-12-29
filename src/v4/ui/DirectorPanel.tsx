import {DirectorRequestPreview} from "./StoryReview";
import { useState } from "react";
import { compileAnimatic } from "../director";
import type { Snapshot, RevisionEdit, AnimaticReceipt } from "../app/contracts";
import { frameToTick, ticksToSeconds, TICKS_PER_SECOND } from "../timeline";

export type AnimaticPreview = { projectId: string; revision: number; url: string; receipt: AnimaticReceipt };
type Props = { snapshot: Snapshot; busy: boolean; edit(command: RevisionEdit, description: string): void; preview?: AnimaticPreview; rendering: string; renderAnimatic(): void; cancel(): void; onEditing(): void };

export function DirectorPanel({ snapshot, busy, edit, preview, rendering, renderAnimatic, cancel, onEditing }: Props) {
  const outline = snapshot.film.outline;
  const active = outline?.scriptRevision === snapshot.film.scriptRevision;
  const current = snapshot.film.proposals.filter(item => item.scriptRevision === snapshot.film.scriptRevision && item.outlineId === outline?.id);
  const latest = current.at(-1);
  const plan = latest && active && outline ? compileAnimatic(outline, latest, snapshot.timeline.frameRate) : undefined;
  const episodeShots=latest?.shots.filter(shot=>snapshot.scenes.find(scene=>scene.id===shot.sceneId)?.episodeId===snapshot.production.activeEpisodeId)??[];
  const episodeTicks=episodeShots.reduce((sum,shot)=>sum+shot.durationTick,0);
  const adopted = snapshot.film.adoptedProposalId === latest?.id && latest !== undefined;
  const [seconds, setSeconds] = useState<Record<string,string>>({});
  const [tick, setTick] = useState(0);
  const showing = preview?.receipt.shots.find(shot => tick >= shot.timelineStartTick && tick < shot.timelineEndTick);
  const entity = (id: string) => outline?.entities.find(item => item.id === id)?.name ?? "未知角色";
  return <section className="panel planning-panel">
    <div className="row between"><h2>导演计划</h2><button className="primary" disabled={busy || !active} onClick={() => edit({ type: "proposeDirector" }, "生成本地导演计划")}>{latest ? "重新拟定计划" : "生成本地导演计划"}</button></div>
    <p className="hint">{!active ? "剧本或节拍未确认，旧计划不能用于当前稿。" : "根据已确认节拍估算时长、保持原文事件顺序。规则预估不代表 AI 导演或真实动作、对白表现。"}</p>
    {latest && active && <>
      <div className="row between"><strong data-testid="planned-time" data-frames={episodeTicks/frameToTick(1,snapshot.timeline.frameRate)}>{episodeShots.length} 镜 · {ticksToSeconds(episodeTicks).toFixed(2)} 秒（计划）</strong>
        <button className="primary" disabled={busy || adopted} onClick={() => edit({ type: "adoptDirectorProposal", proposalId: latest.id }, "采用导演计划")}>{adopted ? "当前计划已采用" : "采用导演计划"}</button></div>
      {!!plan?.issues.length && <details><summary>人工复核提示（{plan.issues.length} 项）</summary>{plan.issues.map((issue,index) => <p className="hint" key={index}>{issue.message}</p>)}</details>}
      <div className="director-grid">
        {episodeShots.map((shot,index) => {
          const key = latest.id + ":" + shot.id;
          const value = seconds[key] ?? String(ticksToSeconds(shot.durationTick));
          const frameTick = frameToTick(1,snapshot.timeline.frameRate);
          const durationTick = Math.round(Number(value) * TICKS_PER_SECOND / frameTick) * frameTick;
          return <article className="shot-card" key={key}>
            <div className="shot-label"><strong>{index + 1}. {shot.title}</strong><span className="badge">{ticksToSeconds(shot.durationTick).toFixed(2)}s</span></div>
            <small>{outline?.scenes.find(scene => scene.id === shot.sceneId)?.title}</small>
            {shot.beatIds.map(id => <p key={id}>{outline?.beats.find(beat => beat.id === id)?.text}</p>)}
            {shot.lines.map(line => <small key={line.beatId}>计划对白 · {entity(line.speakerId)}：{line.text}</small>)}
            {!!shot.referenceEntityIds.length && <small>参考：{shot.referenceEntityIds.map(entity).join("、")}</small>}
            <label className="field">镜头计划秒数<input type="number" step="0.1" min="0.1" aria-label={`计划镜头 ${index+1} 秒数`} value={value} onChange={e => setSeconds(old => ({...old,[key]:e.target.value}))} /></label>
            <button disabled={busy || !Number.isSafeInteger(durationTick) || durationTick <= 0 || durationTick === shot.durationTick} onClick={() => edit({ type: "adjustProposal", proposalId: latest.id, shotId: shot.id, durationTick }, "修改导演计划")}>保存镜头时长为新计划</button>
          </article>;
        })}
      </div>
    </>}
    {active && adopted && !!episodeShots.length && <div className="row wrap"><button className="primary" disabled={!!rendering || busy} onClick={renderAnimatic}>生成故事卷预演</button>
      {rendering && <button onClick={cancel}>取消渲染</button>}<button onClick={onEditing}>进入剪辑</button></div>}
    <DirectorRequestPreview snapshot={snapshot} busy={busy}/>
    {preview && <div className="animatic-box">
      <div className="row between"><strong>故事卷粗预演 · 非正式成片</strong><span className="badge">计划对白 / 静音</span></div>
      <video key={preview.url} aria-label="本地故事卷预演" src={preview.url} controls onLoadedMetadata={() => setTick(0)} onTimeUpdate={e => setTick(Math.round(e.currentTarget.currentTime * TICKS_PER_SECOND))} />
      <p>当前画面：{showing?.visual === "reference" ? "已采用参考静帧" : "占位画面"} · 无真实配音，仅显示计划对白</p>
      {showing?.dialogue.map((line,index) => <p key={index}>{entity(line.speakerId)}：{line.text}</p>)}
      <small>预演依据 {preview.receipt.basisDigest.slice(0,12)} · 修订 {preview.revision} · 不会写入实际剪辑轨。</small>
    </div>}
  </section>;
}
