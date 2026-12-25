import { useEffect, useState } from "react";
import { storyFactPromptRecord } from "@shared/story-fact-prompt";
import type { ProjectWorkspace } from "@shared/types/domain";
import type { StoryFactEvent, StoryFactSelection } from "@shared/types/story-facts";
import { getDesktopClient } from "../../lib/desktop-client";

export function StoryFactSelectionPanel({ workspace, onChange }: { workspace: ProjectWorkspace; onChange: (selection?: StoryFactSelection) => void }) {
  const [branch, setBranch] = useState("现实");
  const [events, setEvents] = useState<StoryFactEvent[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let current = true;
    setEvents([]); setSelected([]); onChange(undefined);
    if (!branch.trim()) return;
    void getDesktopClient().listStoryFacts({ projectId: workspace.project.id, branch }).then((result) => { if (current) setEvents(result.events); }).catch((err: unknown) => { if (current) setMessage(err instanceof Error ? err.message : String(err)); });
    return () => { current = false; };
  }, [workspace.project.id, branch]); // parent callback is stable for each mounted selection panel
  const toggle = (event: StoryFactEvent) => {
    const ids = selected.includes(event.id) ? selected.filter((id) => id !== event.id) : [...selected, event.id];
    const chosen = ids.map((id) => events.find((item) => item.id === id)!).filter(Boolean);
    setSelected(ids);
    onChange(chosen.length ? { branch, events: chosen.map(({ id, sourceDigest }) => ({ id, sourceDigest })) } : undefined);
  };
  return <details className="text-[11px]"><summary>选择发送给 AI 的故事起始事实（可选）</summary>
    <p>仅勾选内容会随每场拆镜发送；请确认故事发生顺序与隐私。未选择的事实不发送，空白或后续变化均为未知。</p>
    <label>故事分支 <input value={branch} onChange={(event) => { setEvents([]); setSelected([]); onChange(undefined); setBranch(event.target.value); }} /></label>
    {message && <p role="status">{message}</p>}
    {events.length === 0 && <p>该分支没有记录，可在作品菜单中维护。</p>}
    {events.map((event) => <label key={event.id} className="block"><input type="checkbox" checked={selected.includes(event.id)} disabled={event.stale || (selected.length >= 20 && !selected.includes(event.id))} onChange={() => toggle(event)} />
      <span>{event.stale ? "来源已变化，不能发送：" : "发送："}{JSON.stringify(storyFactPromptRecord(event, workspace.assets))}</span></label>)}
  </details>;
}
