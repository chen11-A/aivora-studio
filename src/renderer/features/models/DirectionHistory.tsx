import { useMemo } from "react";
import { directionHistory } from "@shared/direction-trace";
import { latestReleases } from "@shared/delivery-learning";
import type { ProjectWorkspace } from "@shared/types/domain";

export function DirectionHistory({ workspace }: { workspace: ProjectWorkspace }) {
  const rows = useMemo(() => directionHistory(workspace), [workspace]);
  const warnings = useMemo(() => latestReleases(workspace).filter(r => r.issue), [workspace]);
  if (!rows.length && !warnings.length) return null;
  return <>
    {warnings.map(r => <p role="status" key={r.episodeId}>
      {workspace.episodes.find(e => e.id === r.episodeId)?.title ?? r.episodeId} · {r.issue}。暂停归因，不沿用旧交付。
    </p>)}
    {rows.length > 0 && <details className="space-y-2" data-testid="technique-history">
    <summary>技法应用与入片 · {rows.length} 条任务</summary>
    <p>按本剧技法应用编号和任务核对。历史单、未关联的手动回片和多层合成缺少完整来源，不分摊功劳。
      正式记录显示剪辑用片区间，转场中是否清晰可见仍需回看。声音和手修文字另核。</p>
    <ol className="max-h-64 overflow-y-auto space-y-2">
      {rows.map(r => <li className="border-t py-1 break-words" key={r.job}>
        <p>{r.shot} · {r.name} · <span title={r.id}>{r.id.slice(0, 8)}</span> · {r.live ? "当前应用" : "历史应用"}</p>
        <p>任务 {r.job} · 批准文字摘要 {r.promptSha.slice(0, 12)} · {r.taskAccepted ? "已登记任务号" : "无远端号"}</p>
        {r.spatial.length > 0 && <p>本机预演配置 · {r.spatial.join("、")}。实际输入请查任务的控制证据。</p>}
        <p>{r.version == null ? "无唯一可核回片" : "候选 V" + r.version +
          (r.declined ? " · 已否决或待修" : r.selected ? " · 当前选用" : " · 未在当前剪辑选用")}</p>
        {r.clip ? <p>最近正式交付 · 源片 {r.clip.from.toFixed(3)}–{r.clip.to.toFixed(3)} 秒
          → 成片 {r.clip.start.toFixed(3)}–{r.clip.end.toFixed(3)} 秒 · {r.clip.rate} 倍 · 定格 {r.clip.freeze} 秒</p>
          : r.pieces?.length ? r.pieces.map((p, i) => <p key={i}>原速拼接贡献 · 源片 {p.from.toFixed(3)}–{p.to.toFixed(3)} 秒
            → 成片 {p.start.toFixed(3)}–{p.end.toFixed(3)} 秒，仅作剪辑记录</p>)
          : <p>最近正式交付无本候选的匹配区间。</p>}
      </li>)}
    </ol>
  </details>}</>;
}
