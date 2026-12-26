import { useState } from "react";
export type CompareSpan = { from: number; to: number };

export function compareSpan(start: string, end: string, common: number): CompareSpan | null {
  const from = Number(start), to = Number(end);
  if (!start.trim() || !end.trim() || !Number.isFinite(common) || !Number.isFinite(from) ||
      !Number.isFinite(to) || from < 0 || to <= from || to > common || to - from < 1 / 30) return null;
  return { from, to };
}

type Props = {
  duration: number; time: number; span?: CompareSpan;
  select: (range?: CompareSpan) => void;
  watch: (side: "A" | "B" | "both") => void;
};

export function CompareRange({duration, time, span, select, watch}: Props) {
  const [start, setStart] = useState("0");
  const [end, setEnd] = useState(String(duration));
  const next = compareSpan(start, end, duration);
  const current = !!span && !!next && span.from === next.from && span.to === next.to;
  return <details>
    <summary>同段复看{span && " · " + span.from + "–" + span.to + " 秒"}</summary>
    <p>按整场时间选择含前后镜的范围，两版都从入点原速播放，保留 A 的混音。只改变此次观看范围。</p>
    <div className="flex flex-wrap items-center gap-2">
      <label>入点 <input type="number" min={0} max={duration} step="any" className="aivora-input w-20"
        value={start} onChange={e => setStart(e.target.value)} /></label>
      <button type="button" onClick={() => setStart(String(Math.min(time, duration)))}>当前位置作入点</button>
      <label>出点 <input type="number" min={0} max={duration} step="any" className="aivora-input w-20"
        value={end} onChange={e => setEnd(e.target.value)} /></label>
      <button type="button" onClick={() => setEnd(String(Math.min(time, duration)))}>当前位置作出点</button>
      <button type="button" className="btn-secondary" disabled={!next} onClick={() => next && select(next)}>设为复看段</button>
      {span && <button type="button" onClick={() => select()}>返回整场</button>}
    </div>
    {!next && <p role="alert">请选择两版共有的原速范围，出点至少晚一帧，最晚 {duration.toFixed(3)} 秒。</p>}
    {current && <div className="flex flex-wrap gap-2">
      <button type="button" onClick={() => watch("A")}>从入点看 A</button>
      <button type="button" onClick={() => watch("B")}>从入点看 B</button>
      <button type="button" onClick={() => watch("both")}>从入点并排看</button>
    </div>}
    <p>先核人物与道具来处、接触和反应先后，再核何时读清文字、声音是否对点。单镜构图不同不代表换了表演。</p>
  </details>;
}
