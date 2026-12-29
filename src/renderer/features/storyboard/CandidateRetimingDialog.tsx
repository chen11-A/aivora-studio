import { useState } from "react";
import { resolveShotTrimWindow } from "@shared/media-selection";
import type { CandidateVideoTiming } from "@shared/candidate-video-timing";
import type { Shot, Take } from "@shared/types/domain";

export function CandidateRetimingDialog({ shot, take, onClose, onConfirm }: {
  shot: Shot; take: Take; onClose: () => void; onConfirm: (timing: CandidateVideoTiming) => void;
}) {
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(take.durationSec ?? 0);
  const [rate, setRate] = useState(1);
  const current = resolveShotTrimWindow(shot);
  const outputDuration = (end - start) / rate;
  const valid = Number.isFinite(start) && Number.isFinite(end) && Number.isFinite(rate) && start >= 0 && end > start && end <= 60 && rate >= 0.5 && rate <= 2 && Math.abs(outputDuration - current.effectiveDurationSec) <= 0.05;
  return <div role="dialog" aria-modal="true" aria-label="变速并保留原声" className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4">
    <div className="w-full max-w-md rounded-xl bg-[var(--bg-panel)] p-5 text-[var(--text-primary)] shadow-xl">
      <h2 className="text-base font-semibold">变速采用版本 {take.versionNumber}，保留原声</h2>
      <p className="mt-2 text-xs">先固定当前镜头的声音来源与时间范围，再应用候选画面的裁点和速度。新画面原声静音；其他配音继续保留。</p>
      <p className="mt-2 text-xs">当前镜头 {current.effectiveDurationSec.toFixed(2)} 秒；原画面源区间 {current.trimInSec.toFixed(2)}–{current.trimOutSec.toFixed(2)} 秒，速度 {current.playbackRate}×。候选素材标记时长 {take.durationSec == null ? "未知（采用前实际核验）" : `${take.durationSec.toFixed(2)} 秒`}。</p>
      <div className="mt-3 grid grid-cols-3 gap-2 text-xs">
        <label>候选入点（秒）<input aria-label="候选入点" type="number" min="0" step="0.01" value={start} onChange={e => setStart(Number(e.target.value))} className="mt-1 w-full rounded bg-[var(--bg-surface)] p-2" /></label>
        <label>候选出点（秒）<input aria-label="候选出点" type="number" min="0" step="0.01" value={end} onChange={e => setEnd(Number(e.target.value))} className="mt-1 w-full rounded bg-[var(--bg-surface)] p-2" /></label>
        <label>速度（倍）<input aria-label="候选速度" type="number" min="0.5" max="2" step="0.05" value={rate} onChange={e => setRate(Number(e.target.value))} className="mt-1 w-full rounded bg-[var(--bg-surface)] p-2" /></label>
      </div>
      <p className="mt-3 text-xs">候选播放 {Number.isFinite(outputDuration) ? outputDuration.toFixed(2) : "—"} 秒；需与当前镜头时长一致。不会自动补定格，提交前会核验实际文件及原声覆盖。</p>
      <div className="mt-4 flex justify-end gap-2"><button type="button" onClick={onClose}>取消</button><button type="button" data-testid="confirm-candidate-retiming" disabled={!valid} onClick={() => onConfirm({ trimInSec: start, trimOutSec: end, playbackRate: rate })} className="rounded bg-emerald-700 px-3 py-2 text-white disabled:opacity-40">确认变速并保原声采用</button></div>
    </div>
  </div>;
}
