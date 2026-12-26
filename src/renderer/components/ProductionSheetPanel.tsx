import { useState } from "react";
import type { BatchGenerationPlan } from "@shared/types/jobs";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { useStudioStore } from "../store/useStudioStore";

const money = (cents: number) => "$" + (cents / 100).toFixed(2);
const modes = { paid_video: "动态视频", still_motion: "静帧运镜", skip: "跳过视频" };

export function ProductionSheetPanel({ plan }: { plan: BatchGenerationPlan }) {
  const [ids, setIds] = useState<string[]>([]);
  const selectMode = useAiGenerationStore(s => s.selectBatchMode);
  const close = useAiGenerationStore(s => s.closeBatchModal);
  const save = useStudioStore(s => s.saveState);
  const sheet = plan.sheet;
  if (!sheet) return null;
  const inspecting = !!plan.inspectOnly;
  const rows = inspecting ? sheet.rows.filter(r => ids.includes(r.shotId)) : sheet.rows;
  const total = rows.reduce((sum, row) => sum + (row.estimatedCents ?? 0), 0);
  const over = sheet.remainingCents !== null && total > sheet.remainingCents;
  const pending = save === "saving" || save === "error";
  return <section className="space-y-2 text-xs leading-relaxed" data-testid="production-sheet">
    <strong>{sheet.direction}</strong>
    <p>{inspecting ? "按已保存版本建议。选镜只准备订单，下一步单独确认费用和外发。" : "只核对下列镜头。不自动补位、换模型或更改已采用素材。"}</p>
    <p>本机处理无云费用。手工网页积分待核，未计入 API 估价。</p>
    {pending && <p role="alert">有改动尚未保存。请保存后重新打开制作单。</p>}
    {sheet.rows.map((row, i) => <div key={row.shotId} className="rounded-lg border border-[var(--border-subtle)] p-2 break-words">
      <label className="flex items-center gap-2 font-medium">
        {inspecting && <input type="checkbox" checked={ids.includes(row.shotId)}
          disabled={row.state !== "available" || pending}
          onChange={() => setIds(prev => prev.includes(row.shotId) ? prev.filter(id => id !== row.shotId) : [...prev, row.shotId])} />}
        {inspecting && (i + 1) + " · "}{row.title} · {row.reason}
      </label>
      <p>{row.source} · {row.audio}</p>
      <p>当前{modes[row.mode]} · {row.method}</p>
      <p>{row.executor}{row.estimatedCents !== undefined && " · 预估 " + money(row.estimatedCents)}</p>
      <details>
        <summary className="cursor-pointer">查看依赖与替代方案</summary>
        {row.dependencies.map((d, n) => <p key={n}>{d}</p>)}
        <p>{row.alternative}</p>
        <button type="button" className="btn-secondary" onClick={() => {
          close();
          void useStudioStore.getState().jumpToShot(row.shotId);
        }}>回到本镜改选或{row.locked ? "解锁" : "锁定"}</button>
      </details>
    </div>)}
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span>{rows.length} 镜 · API 已知预估 {money(total)} · {sheet.frozen ? "已暂停付费" :
        sheet.remainingCents === null ? "未设上限" : "预算剩余 " + money(sheet.remainingCents)}</span>
      {over && <span role="alert">所选合计超出预算</span>}
      {inspecting ? <button className="btn-primary" type="button" disabled={!ids.length || over || sheet.frozen || pending}
        onClick={() => void selectMode(plan.mode, ids)}>核对所选订单</button>
        : !plan.forceCandidates && <button type="button" className="btn-secondary" onClick={() => void selectMode(plan.mode)}>重新选镜</button>}
    </div>
  </section>;
}
