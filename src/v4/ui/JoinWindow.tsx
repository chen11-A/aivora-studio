import { useMemo } from "react";
import type { RevisionEdit, Snapshot } from "../app/contracts";
import { ticksPerFrame, type TimelineClip } from "../timeline";
import { WindowComparison } from "./WindowComparison";

interface Props {
  snapshot: Snapshot;
  shotId: string;
  pair: readonly TimelineClip[];
  disabled: boolean;
  edit(command: RevisionEdit, description: string): void;
}

export function JoinWindow({ snapshot, shotId, pair, disabled, edit }: Props) {
  const { production:p, assets, timeline } = snapshot;
  const step = ticksPerFrame(timeline.frameRate);
  const selection = p.takeSelections.find(s => s.shotId === shotId);
  const first = pair[0]!, second = pair[1]!;
  const total = pair.reduce((n,c) => n + (c.sourceOutTick-c.sourceInTick)/step, 0);
  const base = first.timelineStartTick / step;
  const sha = (id:string) => assets.find(a => a.id === id)?.sha256.slice(0,12);
  const range = useMemo(()=>({ mode:"join" as const, shotId, clipId:first.id, start:0, end:total, shotOffset:0 }),
    [shotId,first.id,total]);
  return <details className="panel" data-testid="join-window">
    <summary>同镜两段合一 · 保声试剪</summary>
    <p>主帧 [{base}, {base+total})，移除第 {second.timelineStartTick/step} 帧前的内切。帧号按项目帧率从零计，终点不含。</p>
    <p className="hint">现画面 {sha(first.assetId)} → {sha(second.assetId)}。保留原声 {sha(first.lockedSource?.assetId??first.assetId)}、镜头长度和两侧剪点。仅本地试剪，可一步撤销。</p>
    <WindowComparison key={JSON.stringify([snapshot.project.id,snapshot.revision,shotId])} snapshot={snapshot}
      range={range} disabled={disabled||!!selection?.locked}
      submit={(takeId,windowEdit)=>edit({type:"adoptShotTake",takeId,fixedWindow:true,windowEdit},"两段合一并保留原声")}/>
  </details>;
}
