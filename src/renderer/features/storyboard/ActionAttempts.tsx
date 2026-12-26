import { useState } from "react";
import { viewingReasons, type ActionAttempt, type Viewing } from "@shared/types/candidate-video-review";
import type { Take } from "@shared/types/domain";

const btn = "btn-secondary text-xs";
const times = { start: "动作起", contact: "夹住或接触", motion: "开始带动", end: "结束（不含）" };
type Props = {
  rows: ActionAttempt[]; change: (rows: ActionAttempt[]) => void;
  take: Take; peer?: Take | null; start: number; end: number; failed: boolean; disabled: boolean;
  viewing?: Viewing; setViewing: (viewing?: Viewing) => void; now?: () => number | undefined;
  seek: (time: number) => void;
};

export function ActionAttempts(p: Props) {
  const [hint, report] = useState("");
  const { rows, take, peer, viewing } = p;
  const me = { takeId: take.id, hash: take.mediaSha256 ?? "" };
  const other = peer && peer.id !== take.id && peer.shotId === take.shotId && peer.kind === "video" &&
    !peer.rejected && peer.mediaSha256 && peer.mediaSha256.toLowerCase() !== me.hash.toLowerCase()
      ? { takeId: peer.id, hash: peer.mediaSha256 } : null;
  function update(a: ActionAttempt, delta: Partial<ActionAttempt>) {
    p.change(rows.map(r => r.id === a.id ? { ...r, localUse: undefined, ...delta } : r));
  }
  function mark(a: ActionAttempt, key: keyof typeof times) {
    const time = p.now?.();
    if (time == null || !Number.isFinite(time) || time < p.start || time > p.end)
      return report("请先在本版可审范围暂停，或输入源片秒数。");
    update(a, { [key]: time });
    report("");
  }
  function sec(label: string, value: number, change: (t: number) => void) {
    return <label>{label} <input type="number" className="input-field w-24" step="any" min={p.start} max={p.end}
      value={Number.isFinite(value) ? value : ""} onChange={e => change(e.target.valueAsNumber)}/></label>;
  }
  const first = viewing?.order[0]?.takeId;
  const priorPeer = viewing?.order.find(item => item.takeId !== me.takeId);
  const mismatch = priorPeer && (priorPeer.takeId !== other?.takeId || priorPeer.hash !== other.hash);
  return <details className="space-y-2">
    <summary className="cursor-pointer">动作精选与本次取舍 · {rows.length} 次记录</summary>
    <fieldset disabled={p.disabled} className="space-y-2">
      <p>先看实际画面。滑脱和重新夹住各记一次，同一动作使用同名。源片秒从本镜原片起算，结束点不含在内。</p>
      {rows.map((a, i) => <fieldset key={a.id} className="rounded border p-2 space-y-2">
        <legend>第 {i + 1} 次</legend>
        <input aria-label="动作名称" className="input-field" placeholder="如 从夹层抽信" value={a.action}
          maxLength={60} onChange={e => update(a, { action: e.target.value })}/>
        <select aria-label="实见结果" value={a.outcome}
          onChange={e => update(a, { outcome: e.target.value as ActionAttempt["outcome"] })}>
          {["未知","滑脱","未完成","完成"].map(x => <option key={x}>{x}</option>)}
        </select>
        <button type="button" className={btn} onClick={() => p.change(rows.filter(r => r.id !== a.id))}>移除此条</button>
        <div className="flex flex-wrap gap-2">{(Object.keys(times) as Array<keyof typeof times>).map(k =>
          <span key={k}>
            {sec(times[k], a[k], t => update(a,{ [k]: t }))}
            {p.now && <button type="button" className={btn} onClick={() => mark(a,k)}>取暂停点</button>}
            <button type="button" className={btn} disabled={!Number.isFinite(a[k])} onClick={() => p.seek(a[k])}>定位</button>
          </span>)}</div>
        <label><input type="checkbox" checked={a.pauseFrom != null}
          onChange={e => update(a, { pauseFrom: e.target.checked ? p.start : undefined })}/> 有前导停顿</label>
        {a.pauseFrom != null && <>
          {sec("停顿起点", a.pauseFrom, t => update(a, { pauseFrom: t }))}
          <select aria-label="本次停顿处理" value={a.pauseChoice}
            onChange={e => update(a,{ pauseChoice: e.target.value as ActionAttempt["pauseChoice"] })}>
            {["待比较","保留","可精简"].map(x => <option key={x}>{x}</option>)}
          </select>
        </>}
        <input aria-label="实见依据" className="input-field w-full" maxLength={160} value={a.note}
          placeholder="实际发生了什么，有何遮挡，为何保留这次表演" onChange={e => update(a, { note: e.target.value })}/>
        {p.failed && a.outcome === "完成" && take.inkProtection === undefined && <>
          <label><input type="checkbox" checked={!!a.localUse}
            onChange={e => update(a, { localUse: e.target.checked ? { from: a.pauseFrom ?? a.start, to: a.end } : undefined })}/>
            单独批准本镜使用这段做本机试排，确认后仅合成为新候选。原版仍退回</label>
          {a.localUse && <div>{sec("授权起", a.localUse.from, t => update(a, {localUse:{from:t, to:a.localUse!.to}}))}
            {sec("授权止", a.localUse.to, t => update(a, {localUse:{from:a.localUse!.from, to:t}}))}
            <p>请先看清许可范围的全部画面。修改动作后需重新勾选，取消后保存即可撤回后续使用。</p></div>}
        </>}
      </fieldset>)}
      <button type="button" className={btn} disabled={rows.length >= 16} onClick={() => p.change([...rows, {
        id:crypto.randomUUID(), action:rows.at(-1)?.action ?? "", start:p.start, contact:p.start,
        motion:p.start, end:p.end, outcome:"未知", pauseChoice:"待比较", note:"",
      }])}>记录一次尝试</button>
      {hint && <p role="status">{hint}</p>}
      <p>观看顺序由你确认，仅用于这次复盘。未选用不代表否决。</p>
      <select aria-label="观看顺序" value={mismatch ? "changed" : !viewing ? "" : viewing.order.length === 1 ? "one" : first === me.takeId ? "ab" : "ba"}
        onChange={e => {
          const v = e.target.value;
          if (!v) return p.setViewing(undefined);
          const order = v === "one" || !other ? [me] : v === "ab" ? [me,other] : [other,me];
          p.setViewing({ order, reason:"仅审看" });
        }}>
        {mismatch && <option value="changed" disabled>原对比对象已换版，请重新确认</option>}
        <option value="">不记录</option><option value="one">仅看 V{take.versionNumber}</option>
        {other && <><option value="ab">先 V{take.versionNumber} 后 V{peer?.versionNumber}</option>
          <option value="ba">先 V{peer?.versionNumber} 后 V{take.versionNumber}</option></>}
      </select>
      {viewing && <select aria-label="本次取舍" value={viewing.reason}
        onChange={e => p.setViewing({ ...viewing, reason:e.target.value as Viewing["reason"] })}>
        {viewingReasons.map(x => <option key={x} disabled={x==="主动比选" && viewing.order.length!==2}>{x}</option>)}
      </select>}
    </fieldset>
  </details>;
}
