import { useMemo, useState } from "react";
import type { ProjectWorkspace } from "@shared/types/domain";
import type { CreativeTopic } from "@shared/types/creative-decision";
import { useCreativeDecisions } from "./useCreativeDecisions";

const labels: Record<CreativeTopic, string> = {
  script: "剧本", style: "风格", sample: "样片", budget: "预算意向", final: "终片", voice: "声线",
};
const states = { pending: "未确认", accepted: "已确认", withdrawn: "已撤回", changed: "依据变化，待复核" };

export function CreativeProgress({ workspace, episodeId, activeShotId }: {
  workspace: ProjectWorkspace;
  episodeId: string;
  activeShotId: string | null;
}) {
  const episode = workspace.episodes.find(e => e.id === episodeId);
  const shots = workspace.shots.filter(s => s.episodeId === episodeId);
  const [selection, setSelection] = useState("");
  const shotId = shots.find(shot => shot.id === selection)?.id;
  const projectId = workspace.project.id;
  const scope = useMemo(() => ({ projectId, episodeId, ...(shotId ? { shotId } : {}) }),
    [projectId, episodeId, shotId]);
  const { rows, notice, busy, record, refresh } = useCreativeDecisions(scope);
  if (!episode) return <p>请选择分集。</p>;

  return <section className="space-y-3 text-[12px]">
    <header className="flex items-center justify-between gap-3">
      <strong>{episode.title} · 已确认 {rows.filter(row => row.status === "accepted").length}/5</strong>
      <button className="btn-secondary" type="button" disabled={busy} onClick={refresh}>刷新依据</button>
    </header>
    <p>只记录本集创作决定。不会生成、扣费、修改预算或签核成片。任务须另行确认。</p>
    {notice && <p role="alert">{notice}</p>}
    {rows.map(row => <article key={row.topic} className="rounded-lg border border-[var(--border-subtle)] p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <strong>{labels[row.topic]} · {states[row.status]}</strong>
        <span className="text-[var(--text-muted)]">记录 {row.revision} · 当前 {row.basis.slice(0, 10)}</span>
      </div>
      {row.topic === "sample" && <label>代表镜
        <select className="input-field ml-2 max-w-[75%]" value={shotId ?? row.sampleShotId ?? ""} disabled={busy}
          onChange={event => setSelection(event.target.value)}>
          <option value="">返回已记录的代表镜</option>
          {shots.map(s => <option key={s.id} value={s.id}>{s.orderIndex + 1} · {s.title}{s.id === activeShotId ? "（当前镜）" : ""}</option>)}
        </select>
      </label>}
      <p className="break-words">{row.summary}</p>
      {row.status === "changed" && row.previous && <p className="text-amber-400 break-words">
        原记录 {row.previous.basis.slice(0, 10)} · {row.previous.summary}
      </p>}
      {row.blocked && <p>{row.blocked}</p>}
      <div className="flex gap-2">
        {row.status !== "accepted" && <button type="button" className="btn-secondary"
          disabled={busy || !!row.blocked} onClick={() => void record(row, true)}>确认本版{labels[row.topic]}</button>}
        {(row.status === "accepted" || row.status === "changed") && <button type="button"
          className="btn-secondary" disabled={busy} onClick={() => void record(row, false)}>撤回此项记录</button>}
      </div>
    </article>)}
  </section>;
}
