import { isEpisodeFrozen } from "@shared/rework-impact";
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
  const [notice, report] = useState("");
  const sheet = plan.sheet;
  if (!sheet) return null;
  const inspecting = !!plan.inspectOnly;
  const rows = inspecting ? sheet.rows.filter(r => ids.includes(r.shotId)) : sheet.rows;
  const total = rows.reduce((sum, row) => sum + (row.estimatedCents ?? 0), 0);
  const over = sheet.remainingCents !== null && total > sheet.remainingCents;
  const pending = save === "saving" || save === "error";
  const sample = inspecting ? sheet.sample : undefined;
  const apply = (row: (typeof rows)[number], target: keyof typeof modes) => {
    const store = useStudioStore.getState();
    const ws = store.workspace;
    const current = ws?.shots.find(s => s.id === row.shotId);
    if (!inspecting || !ws || ws.readOnlyReason || ws.archiveRescue || isEpisodeFrozen(ws, plan.episodeId) || ws.project.id !== plan.projectId ||
        (store.activeEpisodeId ?? ws.episodes[0]?.id) !== plan.episodeId ||
        !current || current.episodeId !== plan.episodeId || current.locked || row.locked ||
        !row.director || current.updatedAt !== row.director.shotUpdatedAt || current.videoPlanMode !== row.mode ||
        store.saveState === "saving" || store.saveState === "error" ||
        useAiGenerationStore.getState().pendingBatchPlan !== plan) {
      report("制作依据已变化、只读或尚未保存，请重新打开制作单。");
      return;
    }
    store.editShot({ shotId: row.shotId, videoPlanMode: target });
    close();
    void useStudioStore.getState().jumpToShot(row.shotId);
  };
  return <section className="space-y-2 text-xs leading-relaxed" data-testid="production-sheet">
    <strong>{sheet.direction}</strong>
    <p>{inspecting ? "按已保存版本建议。选镜只准备订单，下一步单独确认费用和外发。" : "只核对下列镜头。不自动补位、换模型或更改已采用素材。"}</p>
    <p>本机处理无云费用。手工网页积分待核，未计入 API 估价。</p>
    {pending && <p role="alert">有改动尚未保存。请保存后重新打开制作单。</p>}
    {notice && <p role="alert">{notice}</p>}
    {inspecting && sheet.returns?.map(r => <div key={r.revision} className="text-amber-400">
      优先复看退回范围 {r.label} · 记录 {r.revision}。{r.note}
      {r.contiguous ? "按原镜组重新审看，不自动指定返修镜。" : "原镜组已变化，请核对顺序。"}
    </div>)}
    {sample && <div className="rounded-lg border border-[var(--border-subtle)] p-2">
      <strong>建议连看 {sample.context.map(id => sheet.rows.findIndex(r => r.shotId === id) + 1).join(" → ")}</strong>
      <p>{sample.risks.join("、") || "退回复核"} · {sample.reason}</p>
      <p>{sample.uncovered.length ? "既有认可未覆盖 " + sample.uncovered.join("、") : "本段仍需独立复核"}</p>
      <p>优先处理退回，再按未覆盖风险与当前任务报价比较。仅计中心镜新增订单，其他工序另核。</p>
      {sample.estimatedCents !== undefined && <p>本轮建议新增预估 {money(sample.estimatedCents)}</p>}
      {sample.order && <button type="button" className="btn-secondary" disabled={pending || sheet.frozen ||
        ids.length > 0 || !sheet.rows.some(r => r.shotId === sample.shotId && r.state === "available")}
        onClick={() => setIds([sample.shotId])}>仅勾选建议第 {sheet.rows.findIndex(r => r.shotId === sample.shotId) + 1} 镜</button>}
      {!!ids.length && <button type="button" className="btn-secondary" onClick={() => setIds([])}>清除勾选</button>}
    </div>}
    {sheet.rows.map((row, i) => <div key={row.shotId} className="rounded-lg border border-[var(--border-subtle)] p-2 break-words">
      <label className="flex items-center gap-2 font-medium">
        {inspecting && <input type="checkbox" checked={ids.includes(row.shotId)}
          disabled={row.state !== "available" || pending}
          onChange={() => setIds(prev => prev.includes(row.shotId) ? prev.filter(id => id !== row.shotId) : [...prev, row.shotId])} />}
        {inspecting && (i + 1) + " · "}{row.title} · {row.reason}
      </label>
      <p>{row.source} · {row.audio}</p>
      <p>当前{modes[row.mode]} · {row.method}</p>
      {row.performance && Object.values(row.performance).some(list => list.length) &&
        <details className="rounded border border-[var(--border-subtle)] p-2">
          <summary className="cursor-pointer">本镜表演 · {row.performance.sources.length} 段可复看 · {row.performance.questions.length} 项待决定</summary>
          {row.performance.fixed.map((s,n) => <p key={"fixed"+n}>{s}</p>)}
          {row.performance.choices.map((s,n) => <p key={"choice"+n}>允许变化 · {s}</p>)}
          {row.performance.gaps.map((s,n) => <p key={"gap"+n}>该版未达标 · {s}</p>)}
          {row.performance.sources.map((s,n) => <p key={"source"+n}>候选源片 · {s}</p>)}
          {row.performance.questions.map((s,n) => <p key={"q"+n}>待决定 · {s}</p>)}
          {!!row.performance.sources.length && <p>回到本镜，在局部补拍中选择动作试排。尚未确认剪点或采用。</p>}
        </details>}
      {row.director && <>
        <p>依据 · {row.director.triggers.join("、")}</p>
        {!!row.director.uncovered.length && <p>本镜未覆盖风险 · {row.director.uncovered.join("、")}</p>}
        <p>{row.director.spatial} · 仅作本地建议，不改变外发参考</p>
        {row.director.conflicts.map((text, n) => <p key={n} className="text-[var(--accent-amber-text)]">待调整 · {text}</p>)}
        {inspecting && !row.locked && row.director.target && row.director.target !== row.mode &&
          <button type="button" className="btn-secondary" disabled={pending || !!ids.length}
            onClick={() => apply(row, row.director!.target!)}>
            本镜改为{modes[row.director.target]}并返回分镜 · 不下单
          </button>}
      </>}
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
