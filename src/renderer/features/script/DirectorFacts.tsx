import { useState, type ReactNode } from "react";
import type { ProjectWorkspace } from "@shared/types/domain";
import type { StoryFactSelection } from "@shared/types/story-facts";
import { StoryFactSelectionPanel } from "./StoryFactSelection";

export function DirectorFacts({ workspace, firstId, children }: {
  workspace: ProjectWorkspace;
  firstId?: string;
  children: (facts: StoryFactSelection | undefined, blocked: boolean) => ReactNode;
}) {
  const [enabled, setEnabled] = useState(false);
  const [facts, choose] = useState<StoryFactSelection>();
  const [approved, approve] = useState<StoryFactSelection>();
  return <>
    <label className="flex gap-2 text-xs">
      <input type="checkbox" checked={enabled} onChange={e => {
        setEnabled(e.target.checked); choose(undefined); approve(undefined);
      }} />
      为本次 AI 拆镜附上已确认的故事事实
    </label>
    {enabled && <div className="space-y-2 text-xs">
      本集开场前已成立的事实会发给每场导演。请填写故事时间上限，再勾选事实。角色知情不等于允许观众提前得知。
      <StoryFactSelectionPanel workspace={workspace} activeShotId={firstId ?? "__new_episode__"} onChange={choose} />
      {facts?.beforeOrder !== undefined && <label className="flex gap-2">
        <input type="checkbox" checked={facts === approved}
          onChange={e => approve(e.target.checked ? facts : undefined)} />
        同意随本次各场请求发送「{facts.branch}」时间点 {facts.beforeOrder} 之前的 {facts.events.length} 条勾选记录及证据
      </label>}
    </div>}
    {children(enabled ? facts : undefined, enabled && (facts?.beforeOrder === undefined || facts !== approved))}
  </>;
}
