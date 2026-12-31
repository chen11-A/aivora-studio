import { useMemo, useState } from "react";
import type { Snapshot } from "../app/contracts";
import { currentDirectorProposal } from "../film";
import { LetterMotion } from "./LetterMotion";
import { CutStrip } from "./CutStrip";
import { artContinuity } from "../stage/art-continuity";
import { heldReviewShots } from "../film/feedback";
import { findPlan, findReview, previousShot, shotStudio } from "../stage/studio";
import { assertWindowSourceAllowed, ticksPerFrame, type RenderPlan } from "../timeline";

interface Props {
  snapshot: Snapshot;
  plan: RenderPlan;
  disabled: boolean;
  show(id: string, frame: number): void;
}

function reviewRows(snapshot: Snapshot, plan: RenderPlan) {
  const proposal = currentDirectorProposal(snapshot.film);
  const step = ticksPerFrame(plan.frameRate);
  const holds = new Set(heldReviewShots(snapshot));
  const { takes, takeSelections } = snapshot.production;
  const hashes = new Map(snapshot.assets.map(a => [a.id, a.sha256]));
  return plan.videoSpans.map((span, index) => {
    const shot = proposal?.shots.find(s => s.id === span.shotId);
    const before = plan.videoSpans[index - 1];
    const notes: string[] = [];
    if (!shot || !proposal) return { span, title: "独立素材", notes: ["没有当前分镜绑定"] };
    if (holds.has(shot.id)) notes.push("选版有未解决的退回意见");
    const stage = findPlan(snapshot, shot);
    const prior=proposal.shots.find(s=>s.id===before?.shotId);
    if(prior && prior.id!==shot.id)notes.push(...artContinuity(snapshot,prior,shot));
    const expected = stage && previousShot(snapshot, shot, stage.plan);
    if (expected && before?.shotId !== shot.id && before?.shotId !== expected.id && stage.plan.relation !== "resume")
      notes.push("实际前镜与排练依据不同，请复核入态");
    if (stage && !findReview(snapshot, shot)) notes.push("已有排练，缺少实帧标注");
    notes.push(...shotStudio(snapshot, shot).issues);
    if (span.transitionIn) notes.push("转场区须另看混合画面");
    const current = takeSelections.find(t => t.shotId === shot.id);
    const unique = new Set<string>();
    let full = 0;
    for (const t of takes) {
      const hash = hashes.get(t.assetId);
      if (!hash || hash === hashes.get(span.assetId) || t.shotId !== shot.id || t.stageGuide ||
        t.staleReason || t.proposalId !== proposal.id || t.scriptRevision !== proposal.scriptRevision ||
        t.outlineId !== proposal.outlineId || t.sourceOutTick - t.sourceInTick < step) continue;
      try { assertWindowSourceAllowed(snapshot.film.revisionCards, t, snapshot.assets, takes); }
      catch { continue; }
      const key = JSON.stringify([hash, t.sourceInTick, t.sourceOutTick]);
      if (unique.has(key)) continue;
      unique.add(key);
      if (t.sourceOutTick - t.sourceInTick >= span.outputFrames * step) full++;
    }
    const info = current?.locked ? "已锁镜" : !current || current.takeId !== span.takeId ? "请核对原选版" :
      unique.size ? "异源候选 " + unique.size + " 段，原速足长 " + full + " 段" : "没有符合初筛的异源候选";
    return { span, title: shot.title, notes: [...new Set(notes)], info, measure:stage?.plan.action==="pull" };
  });
}

export function SequenceReview({ snapshot, plan, disabled, show }: Props) {
  const [open, setOpen] = useState(false);
  const rows = useMemo(() => open ? reviewRows(snapshot, plan) : [], [open, snapshot, plan]);
  return <details data-testid="sequence-review" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>整集接缝与可替换素材 · {plan.videoSpans.length} 段</summary>
    {open && <CutStrip key={JSON.stringify([snapshot.project.id,snapshot.revision,snapshot.production.activeEpisodeId])} snapshot={snapshot} plan={plan} disabled={disabled} show={show}/>}
    <p className="hint">按实际剪辑顺序排列。只核记录、来源和时长。接触、字迹、声音与使用许可需看实片确认。</p>
    <div style={{maxHeight: 300, overflow: "auto"}}>
      {rows.map(({span, title, notes, info, measure}, i) => {
        const prev = rows[i - 1]?.span;
        return <div className="panel" key={span.clipId} data-testid="sequence-row">
          <div className="row wrap">
            {prev && <button disabled={disabled} onClick={() => show(prev.clipId, prev.outputStartFrame + prev.outputFrames - 1)}>前段末帧</button>}
            <button disabled={disabled} onClick={() => show(span.clipId, span.outputStartFrame)}>本段首帧</button>
            <strong>{i + 1} · {title}</strong><small>{info}</small>
          </div>
          {notes.map(note => <div key={note}>{note}</div>)}
          {measure && <LetterMotion key={JSON.stringify([snapshot.project.id,snapshot.revision,span.clipId])}
            snapshot={snapshot} clipId={span.clipId} disabled={disabled}/>}
        </div>;
      })}
    </div>
  </details>;
}
