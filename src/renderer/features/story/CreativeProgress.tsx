import { useMemo, useState } from "react";
import type { ProjectWorkspace } from "@shared/types/domain";
import type { CreativeTopic } from "@shared/types/creative-decision";
import { CreativeSampleRange } from "./CreativeSampleRange";
import { useCreativeDecisions } from "./useCreativeDecisions";

const labels: Record<CreativeTopic, string> = {
  script: "剧本", style: "风格", sample: "样片", budget: "预算意向", final: "终片", voice: "声线",
};
const states = { returned: "退回修改", paused: "已暂停决定", pending: "未确认", accepted: "已确认", withdrawn: "已撤回", changed: "依据变化，待复核" };

export function CreativeProgress({ workspace, episodeId, activeShotId }: {
  workspace: ProjectWorkspace;
  episodeId: string;
  activeShotId: string | null;
}) {
  const episode = workspace.episodes.find(e => e.id === episodeId);
  const shots = workspace.shots.filter(s => s.episodeId === episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  const [selection, setSelection] = useState({ start: "", end: "" });
  const [notes, setNotes] = useState<Record<string, string>>({});
  const first = shots.findIndex(s => s.id === selection.start);
  const last = shots.findIndex(s => s.id === selection.end);
  const shotId = first >= 0 && last >= first ? selection.start : undefined;
  const throughShotId = shotId ? selection.end : undefined;
  const projectId = workspace.project.id;
  const scope = useMemo(() => ({ projectId, episodeId, ...(shotId ? { shotId, throughShotId } : {}) }),
    [projectId, episodeId, shotId, throughShotId]);
  const { rows, notice, busy, record, refresh } = useCreativeDecisions(scope);
  if (!episode) return <p>请选择分集。</p>;

  return <section className="space-y-3 text-[12px]">
    <header className="flex items-center justify-between gap-3">
      <strong>{episode.title} · 当前所选范围已确认 {rows.filter(row => row.status === "accepted").length}/5</strong>
      <button className="btn-secondary" type="button" disabled={busy} onClick={refresh}>刷新依据</button>
    </header>
    <p>只记录本集创作决定。不会生成、扣费、修改预算或签核成片。任务须另行确认。退回和暂停只记录意见，不会停止队列。</p>
    {notice && <p role="alert">{notice}</p>}
    {rows.map(row => <article key={row.topic} className="rounded-lg border border-[var(--border-subtle)] p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <strong>{labels[row.topic]} · {states[row.status]}</strong>
        <span className="text-[var(--text-muted)]">记录 {row.revision} · 当前 {row.basis.slice(0, 10)}</span>
      </div>
      {row.topic === "sample" && <CreativeSampleRange workspace={workspace} shots={shots}
        activeShotId={activeShotId} ids={row.sampleShotIds ?? []} coverage={row.coverage ?? []} busy={busy} blocked={row.blocked}
        select={(start, end) => setSelection({ start, end })} />}
      {!!row.coverage?.length && <details>
        <summary className="cursor-pointer">已记录 {row.coverage.length} 段 · 每段独立确认</summary>
        {row.coverage.map(c => {
          const start = shots.findIndex(s => s.id === c.shotIds[0]);
          const contiguous = start >= 0 && c.shotIds.every((id, i) => shots[start + i]?.id === id);
          return <div key={c.revision} className="py-1 break-words">
            <button type="button" className="underline" disabled={busy || !contiguous}
              onClick={() => setSelection({ start: c.shotIds[0]!, end: c.shotIds[c.shotIds.length - 1]! })}>
              记录 {c.revision} · {states[c.status]} · {contiguous ? "选看这一段" : "镜序已变，请重新选段"}
            </button>
            <p>{c.summary}</p>
            {!!c.risks.length && <p>本段关注 · {c.risks.join("、")}</p>}
            {c.note && <p>{c.note}</p>}
          </div>;
        })}
      </details>}
      {row.topic === "script" && <details><summary className="cursor-pointer">查看剧本</summary>
        <p className="whitespace-pre-wrap break-words max-h-60 overflow-auto">{episode.scriptText}</p>
      </details>}
      {row.dependencies && <details>
        <summary className="cursor-pointer">逐镜查看拟用参考和声线 · {row.dependencies.filter(d => d.changed).length} 镜变化</summary>
        <p>按场次与当前造型列出。实际发送的槽位以任务确认单为准。锁定镜不会被改写。</p>
        {row.removedShotIds?.length ? <p>已移除 {row.removedShotIds.length} 镜</p> : null}
        {row.dependencies.map(dep => <div key={dep.shotId} className="break-words my-2">
          <strong className={dep.changed ? "text-amber-400" : ""}>{dep.title}
            {dep.locked && " · 锁定"}{dep.changed && " · 待复核"} · {dep.basis.slice(0, 10)}</strong>
          {dep.references.map((ref, i) => <p key={i}>{ref}</p>)}
        </div>)}
      </details>}
      <p className="break-words">{row.summary}</p>
      {row.status === "changed" && row.previous && <p className="text-amber-400 break-words">
        原记录 {row.previous.basis.slice(0, 10)} · {row.previous.summary}
      </p>}
      {row.blocked && <p>{row.blocked}</p>}
      {row.previous?.note && <p className="break-words">上次意见 · {row.previous.note}</p>}
      {!!row.responses?.length && <details>
        <summary className="cursor-pointer">历史意见 · {row.responses.length} 条</summary>
        {row.responses.map(r => <p key={r.revision} className="break-words">
          {new Date(r.savedAt).toLocaleString()} · {states[r.response]} · {r.summary} {r.note}
        </p>)}
      </details>}
      <details key={row.topic + row.revision + row.basis}>
        <summary className="cursor-pointer">退回修改或暂停决定</summary>
        <textarea className="input-field w-full" aria-label={labels[row.topic] + "意见"} maxLength={400} disabled={busy}
          placeholder="退回时请填写修改意见" value={notes[row.basis] ?? ""}
          onChange={e => setNotes({ ...notes, [row.basis]: e.target.value })} />
        <div className="flex gap-2">
          <button type="button" className="btn-secondary" disabled={busy || !notes[row.basis]?.trim()}
            onClick={() => void record(row, false, "returned", notes[row.basis])}>退回修改</button>
          <button type="button" className="btn-secondary" disabled={busy}
            onClick={() => void record(row, false, "paused", notes[row.basis])}>暂停决定</button>
        </div>
      </details>
      <div className="flex gap-2">
        {row.status !== "accepted" && <button type="button" className="btn-secondary"
          disabled={busy || !!row.blocked} onClick={() => void record(row, true)}>确认本版{labels[row.topic]}</button>}
        {(["accepted", "changed", "paused", "returned"].includes(row.status)) && <button type="button"
          className="btn-secondary" disabled={busy} onClick={() => void record(row, false)}>撤回此项记录</button>}
      </div>
    </article>)}
  </section>;
}
