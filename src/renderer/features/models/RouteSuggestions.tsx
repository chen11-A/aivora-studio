import { useState } from "react";
import type { CapabilityKey, ModelCenterSnapshot, ModelRouting } from "@shared/types/provider";
import { useStudioStore } from "../../store/useStudioStore";
import { TASKS, routeOptionsFor } from "./model-assignments";

export function RouteSuggestions({ snapshot }: { snapshot: ModelCenterSnapshot }) {
  const [selected, setSelected] = useState<Partial<ModelRouting>>({});
  const [busy, setBusy] = useState(false);
  const update = useStudioStore(s => s.updateRouting);
  const slots = TASKS.flatMap(({ key, label }) => {
    if (snapshot.routing[key] || snapshot.unavailableSlots?.includes(key)) return [];
    const option = routeOptionsFor(snapshot, key)[0];
    return option ? [{ key, label, option }] : [];
  });
  if (!slots.length) return null;
  function toggle(key: CapabilityKey, checked: boolean) {
    const next = { ...selected };
    if (checked) next[key] = slots.find(s => s.key === key)!.option.binding;
    else delete next[key];
    setSelected(next);
  }
  async function confirm() {
    if (busy || !Object.keys(selected).length) return;
    setBusy(true);
    try { await update(selected, snapshot.routingRevision, true); }
    catch { useStudioStore.getState().showToast("建议已变化或连接不可用，请重新核对。"); }
    finally { setBusy(false); setSelected({}); }
  }
  return <details className="rounded-lg bg-[var(--bg-inset)] p-3 text-xs">
    <summary className="cursor-pointer">可补 {slots.length} 个空白任务 · 查看建议</summary>
    <p className="my-2">按当前目录列出首个可选模型。这里只分配任务，不发起生成。其他模型可在「按任务分配」选择。</p>
    {slots.map(({key,label,option}) => <label key={key} className="flex items-center gap-2 py-1">
      <input type="checkbox" checked={!!selected[key]} disabled={busy} onChange={e => toggle(key,e.target.checked)} />
      {label} · {option.label} · {option.binding.source === "oauth" ? "套餐用量" : "API 单独计费或本机执行"}
    </label>)}
    <div className="mt-2 flex gap-2">
      <button type="button" className="btn-secondary" disabled={busy} onClick={() => setSelected({})}>取消选择</button>
      <button type="button" className="btn-primary" disabled={busy || !Object.keys(selected).length} onClick={() => void confirm()}>确认勾选项</button>
    </div>
  </details>;
}
