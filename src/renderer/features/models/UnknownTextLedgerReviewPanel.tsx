import { useCallback, useEffect, useRef, useState } from "react";
import type { UnknownTextLedgerReview } from "@shared/types/budget-manual-review";
import { getDesktopClient } from "../../lib/desktop-client";

export function UnknownTextLedgerReviewPanel({ projectId, onReviewed }: { projectId: string; onReviewed: () => void }) {
  const [rows, setRows] = useState<UnknownTextLedgerReview[]>([]);
  const [selected, setSelected] = useState<UnknownTextLedgerReview | null>(null);
  const [amount, setAmount] = useState(""), [evidence, setEvidence] = useState("");
  const [checks, setChecks] = useState<[boolean, boolean, boolean]>([false, false, false]);
  const [message, setMessage] = useState(""), [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const refresh = useCallback(async () => { try { const next = await getDesktopClient().listUnknownTextLedgerReviews(projectId); if (mounted.current) setRows(next); } catch (error) { if (mounted.current) setMessage(error instanceof Error ? error.message : String(error)); } }, [projectId]);
  useEffect(() => { mounted.current = true; void refresh(); return () => { mounted.current = false; }; }, [refresh]);
  const choose = (row: UnknownTextLedgerReview) => { setSelected(row); setAmount(""); setEvidence(""); setChecks([false, false, false]); setMessage(""); };
  const confirm = async () => {
    if (!selected) return;
    if (!/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(amount.trim())) { setMessage("请输入明确金额，未扣费填写 0。"); return; }
    setBusy(true); setMessage("");
    try {
      await getDesktopClient().confirmUnknownTextLedgerReview({ projectId, ledgerId: selected.ledgerId, snapshot: selected.snapshot, declaredCents: Math.round(Number(amount) * 100), evidenceNote: evidence, providerReviewed: checks[0], amountDeclared: checks[1], understandsRetryRisk: checks[2] });
      if (!mounted.current) return;
      setSelected(null); await refresh(); if (!mounted.current) return; onReviewed(); setMessage("已记录你的金额声明并解除这一条账本阻断；金额仅为用户声明，实际费用仍以供应商账单为准。不会自动重发。");
    } catch (error) { if (mounted.current) setMessage(error instanceof Error ? error.message : String(error)); } finally { if (mounted.current) setBusy(false); }
  };
  if (!rows.length && !message) return null;
  return <div className="border rounded p-2 text-[11px]" data-testid="unknown-text-ledger-reviews">
    <strong>逐条核对文本请求账本</strong>
    <p>请先到供应商侧按时间、供应商和模型核对。旧记录未保存端点及请求原文；无法确认对应账单时请保留待核，不要声明。</p>
    {rows.map((row) => <div key={row.ledgerId} className="border-t mt-2 pt-2">
      <p>账本 {row.ledgerId} · {row.createdAt} · {row.providerLabel || "供应商未知"} · {row.modelId || "模型未知"} · 预留 ${(row.reservedCents / 100).toFixed(2)}</p>
      <p>输入摘要 {row.inputSha256} · 远端任务号 {row.remoteTaskId ?? "无记录"}{row.active ? " · 请求仍在运行" : ""}</p>
      {row.unavailableReason && <p>{row.unavailableReason}</p>}
      <button type="button" disabled={row.active || Boolean(row.unavailableReason) || busy} onClick={() => choose(row)}>核对这一条</button>
      {selected?.ledgerId === row.ledgerId && <div>
        <label>核对后本笔金额（美元；未扣费填 0）<input value={amount} onChange={(event) => setAmount(event.target.value)} inputMode="decimal" /></label>
        <label>核对依据（不要填写凭据）<input value={evidence} maxLength={500} onChange={(event) => setEvidence(event.target.value)} /></label>
        {["我已在供应商侧核对这笔请求", "我声明上述金额属于此笔请求，金额并非应用自动核实", "我了解后续重新提交可能再次收费，且本操作不会自动重发"].map((label, index) => <label className="block" key={label}><input type="checkbox" checked={checks[index]} onChange={(event) => setChecks((current) => { const next: [boolean, boolean, boolean] = [...current]; next[index] = event.target.checked; return next; })} /> {label}</label>)}
        <button type="button" disabled={busy || !checks.every(Boolean) || evidence.trim().length < 2 || !amount.trim()} onClick={() => void confirm()}>确认声明并解除本条阻断</button>
        <button type="button" onClick={() => setSelected(null)}>取消</button>
      </div>}
    </div>)}
    {message && <p role="status">{message}</p>}
  </div>;
}
