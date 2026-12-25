import { useCallback, useEffect, useState } from "react";
import type { InterruptedDirectorScene } from "@shared/types/director-recovery";
import { getDesktopClient } from "../../lib/desktop-client";

export function DirectorInterruptedPanel({ projectId, episodeId, directorLoading }: { projectId: string; episodeId: string; directorLoading: boolean }) {
  const [rows, setRows] = useState<InterruptedDirectorScene[]>([]);
  const [checks, setChecks] = useState<Record<string, [boolean, boolean, boolean]>>({});
  const [outcomes, setOutcomes] = useState<Record<string, "no_charge" | "paid" | "unknown">>({});
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    try { setRows(await getDesktopClient().listInterruptedDirectorScenes({ projectId, episodeId })); }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
  }, [projectId, episodeId]);
  useEffect(() => { void refresh(); }, [refresh, directorLoading]);
  const update = (id: string, index: number, checked: boolean) => setChecks((current) => {
    const next: [boolean, boolean, boolean] = [...(current[id] ?? [false, false, false])]; next[index] = checked; return { ...current, [id]: next };
  });
  const resolve = async (row: InterruptedDirectorScene) => {
    const flags = checks[row.inputDigest] ?? [false, false, false]; setBusy(true); setMessage("");
    try {
      const outcome = outcomes[row.inputDigest];
      if (!outcome) throw new Error("请选择供应商核对后的费用结果。");
      await getDesktopClient().resolveInterruptedDirectorScene({ projectId, episodeId, inputDigest: row.inputDigest, expectedCreatedAt: row.createdAt, providerReviewed: flags[0], confirmedNoCharge: outcome === "no_charge" && flags[1], confirmedAdditionalCharge: outcome !== "no_charge" && flags[1], understandsRetryRisk: flags[2], chargeOutcome: outcome, expectedLedgerSnapshot: row.ledgerSnapshot });
      setMessage("已解除这条中断标记，原账本及核对记录没有改变；不会自动发出请求。");
      setChecks((current) => ({ ...current, [row.inputDigest]: [false, false, false] })); await refresh();
    } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); } finally { setBusy(false); }
  };
  if (!rows.length && !message) return null;
  return <div className="rounded-lg border border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)] p-2 text-[11px]" data-testid="director-interrupted-panel">
    <strong>分场请求待核，已阻止自动重发</strong>
    <button type="button" onClick={() => { setChecks({}); setOutcomes({}); void refresh(); }}>刷新账本状态</button>
    {rows.map((row) => <div key={row.inputDigest} className="mt-2 border-t border-[var(--border-subtle)] pt-2">
      <p>{row.sceneLabel} · {row.modelLabel} · {row.createdAt}</p>
      <p>请求摘要：{row.inputDigest}</p><p>账本：{row.ledgerId ?? "未关联（派发和费用未知）"} · {row.ledgerStatus ?? "未知"} · {row.dispatched === null ? "是否发送未知" : row.dispatched ? "已标记发送" : "未标记发送"}{row.reservedCents !== null ? ` · 预留 ${row.reservedCents} 分` : ""}{row.quotedCents !== null ? ` · 账本估算 ${row.quotedCents} 分` : ""}{row.settledCents !== null ? ` · 已确认金额 ${row.settledCents} 分` : ""}{row.declaredCents !== null ? ` · 人工核对声明 ${row.declaredCents} 分` : ""}</p>
      <p>请先在供应商侧核对对应请求及账单。解除标记不会核销或释放未知账本，也不代表可免费重试。</p>
      {(row.ledgerStatus === "unknown_hold" || row.ledgerStatus === "reserved") && <p>此账本仍待核，请先到作品预算逐条核对，再回来处理场次标记。</p>}
      <label>核对结果 <select value={outcomes[row.inputDigest] ?? ""} onChange={(event) => { const value = event.target.value as "no_charge" | "paid" | "unknown"; setOutcomes((current) => ({ ...current, [row.inputDigest]: value })); setChecks((current) => ({ ...current, [row.inputDigest]: [false, false, false] })); }}><option value="">请选择</option><option value="no_charge">明确未扣费</option><option value="paid">已扣费</option><option value="unknown">金额未知</option></select></label>
      {["我已在供应商侧核对对应请求与账单", outcomes[row.inputDigest] === "no_charge" ? "我明确确认该请求未扣费" : "我明确同意重新生成可能再次收费", "我了解风险并自行决定是否重试"].map((label, index) => <label className="block" key={index}><input type="checkbox" checked={(checks[row.inputDigest] ?? [false, false, false])[index]} onChange={(event) => update(row.inputDigest, index, event.target.checked)} /> {label}</label>)}
      <button type="button" disabled={busy || row.active || directorLoading || !outcomes[row.inputDigest] || row.ledgerStatus === "unknown_hold" || row.ledgerStatus === "reserved" || !(checks[row.inputDigest] ?? []).every(Boolean) || (checks[row.inputDigest] ?? []).length !== 3} onClick={() => void resolve(row)}>解除此条待核标记</button>
      {row.active && <p>请求仍在运行，不能解除。</p>}
    </div>)}
    {message && <p role="status">{message}</p>}
  </div>;
}
