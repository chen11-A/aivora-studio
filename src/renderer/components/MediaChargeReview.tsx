import { useRef, useState } from "react";
import type { MediaChargePreview } from "@shared/types/budget";
import { getDesktopClient } from "../lib/desktop-client";
import { isCurrentStudioSession, studioSessionToken } from "../store/studio-session";
import { useStudioStore } from "../store/useStudioStore";

type Props = {
  projectId: string;
  ledgerId: string;
  review: MediaChargePreview;
  refresh: () => Promise<void>;
};

export function MediaChargeReview({ projectId, ledgerId, review, refresh }: Props) {
  const showToast = useStudioStore((s) => s.showToast);
  const session = useRef(studioSessionToken());
  const locked = useRef(false);
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState("");
  const [checked, setChecked] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const cents = /^\d{1,7}(\.\d{1,2})?$/.test(amount) ? Math.round(Number(amount) * 100) : -1;
  const ready = checked && agreed && !!date && cents >= 0 && cents <= 100_000_000;
  const current = () => isCurrentStudioSession(session.current, projectId);
  function clearApproval() { setChecked(false); setAgreed(false); }

  async function confirm() {
    if (!ready || locked.current || !current()) return;
    locked.current = true;
    setBusy(true);
    try {
      await getDesktopClient().confirmMediaCharge({
        projectId, ledgerId, snapshot: review.snapshot, statementDate: date,
        declaredCents: cents, providerReviewed: checked, understandsRisk: agreed,
      });
      if (current()) showToast("已按申报金额暂记，未重新发送任务。");
    } catch {
      if (current()) showToast("未取得核对结果，请刷新账本查看。");
    } finally {
      if (current()) {
        clearApproval();
        await refresh();
        locked.current = false;
        setBusy(false);
      }
    }
  }

  return (
    <details className="text-xs leading-relaxed">
      <summary className="cursor-pointer">核对这笔 xAI {review.kind === "image" ? "图片" : "视频"}费用</summary>
      <div className="break-words">{review.providerLabel} · {review.modelId} · 凭据代次 {review.connectionTag}</div>
      <div>{new Date(review.createdAt).toLocaleString()} · 原预留 ${(review.reservedCents / 100).toFixed(2)}</div>
      <div>账目 {ledgerId}。无法唯一对应时保留待核。</div>
      <fieldset className="grid gap-2 mt-2" disabled={busy}>
        <label>账单日期 <input type="date" value={date}
          onChange={(e) => { setDate(e.target.value); clearApproval(); }} /></label>
        <label>申报美元 <input className="w-24" inputMode="decimal" placeholder="精确到分" value={amount}
          onChange={(e) => { setAmount(e.target.value); clearApproval(); }} /></label>
        <label><input type="checkbox" checked={checked}
          onChange={(e) => setChecked(e.target.checked)} /> 已在原账号核对本次任务、日期和费用</label>
        <label><input type="checkbox" checked={agreed}
          onChange={(e) => setAgreed(e.target.checked)} /> 同意按申报金额暂记并更新可用预算，仅修改本地账本</label>
        <button className="btn-secondary" type="button" disabled={!ready || busy} onClick={() => void confirm()}>
          {busy ? "正在核对…" : "确认暂记，不重新生成"}
        </button>
      </fieldset>
    </details>
  );
}
