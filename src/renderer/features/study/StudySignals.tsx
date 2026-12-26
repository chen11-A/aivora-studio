import { useMemo } from "react";
import { soundOrder, studyBreakdown } from "@shared/study-analysis";
import { studyAt, type StudyEdit, type StudyMark, type StudyScan } from "@shared/reference-study";

type Props = {
  scan: StudyScan; edit: StudyEdit; current: number;
  seek: (frame: number, source?: number) => void;
  change: (value: StudyEdit) => void;
  locate: (kind: StudyMark["kind"], from: number, to: number) => void;
};
const clock = (t: number) => t.toFixed(3);
const button = "btn-secondary text-xs";
const where = (cell: number) => "第" + (1 + (cell >> 2)) + "行第" + (1 + cell % 4) + "列";

export function StudySignals({ scan, edit, current, seek, change, locate }: Props) {
  const { shots } = edit;
  const breakdown = useMemo(() => studyBreakdown(scan, shots), [scan, shots]);
  if (!breakdown) return null;
  const { rows, sounds } = breakdown;
  const row = rows[current]!;
  const { motion, actions, audible, method, pair } = row;
  const shot = shots[current]!;
  const starts = rows.flatMap((r, i) => shots[i]!.scene || r.sceneCue ? [i] : []);
  const jump = (t: number) => seek(studyAt(scan.times, t), t);
  const measure = (t: number) => <button type="button" className={button}
    onClick={() => jump(t)}>{clock(t)} 秒</button>;
  const manual = edit.marks.filter(m => m.kind === "action" && m.from >= row.start && m.from < row.end);
  const cross = edit.marks.filter(m => m.kind === "sound" && m.from < row.end && m.to > row.start &&
    (m.from < row.start || m.to > row.end));

  return <section className="space-y-2 rounded border border-white/15 p-2" data-testid="study-signals">
    <h5 className="font-semibold">镜 {current + 1} · 本机拉片线索</h5>
    <p>量测 · {row.next - row.first} 帧，{clock(row.duration)} 秒。平均亮度 {row.light}，帧均亮度范围 {row.min}–{row.max}，
      平均反差 {row.contrast}，右半与左半亮度差 {row.side}。</p>
    <p>估计 · {motion.pairs} 对相邻帧有明显整体平移，水平净移 {motion.x} 格，垂直 {motion.y} 格。{motion.cue}</p>
    <p>推测 · {row.stage} {row.sceneCue}</p>
    <details>
      <summary>叙事分段建议 · {starts.length} 段，已划 {shots.filter(s => s.scene).length} 场</summary>
      <p>沿用你划的场次，还会提示明暗跳变伴随节奏变化或声能低谷的剪点。只有勾选“本镜另起一场”才会改分场。</p>
      <ol className="max-h-40 space-y-1 overflow-auto">
        {starts.map((first, n) => {
          const next = starts[n + 1] ?? rows.length;
          const r = rows[first]!;
          const duration = rows[next - 1]!.end - r.start;
          return <li key={first}>
            <button type="button" className={button} onClick={() => seek(r.first)}>镜 {first + 1}–{next}</button>
            {" "}{clock(r.start)}–{clock(r.start + duration)} 秒 · 平均镜长 {(duration / (next - first)).toFixed(2)} 秒 ·
            {shots[first]!.scene ? "已划分" : "建议核对换场"} · {shots[first]!.narrative || r.stage}
          </li>;
        })}
      </ol>
    </details>
    <details>
      <summary>表演与局部变化 · {actions.length} 段</summary>
      <p>按 4×4 分区定位变化。动作、接触、视线或仅有字幕变化，请逐帧区分。取时点仅填入下方标记编辑框。</p>
      <ol className="max-h-52 space-y-1 overflow-auto">
        {actions.map(a => <li key={a.from} className="border-t pt-1">
          起 {measure(a.from)} 峰 {measure(scan.times[a.peak]!)} 末帧 {measure(scan.times[a.last]!)}
          <p>{where(a.hotspot)} · 峰值差 {a.score}，之后平稳约 {clock(a.hold)} 秒</p>
          <button type="button" className={button} onClick={() => locate("action", a.from, a.to)}>取动作时点</button>
        </li>)}
      </ol>
      {!actions.length && <p>未找到明确局部变化。细小表演可能漏掉，可在下方手动标记。</p>}
    </details>
    {scan.audioState === "decoded" && <details>
      <summary>声音先后与跨镜 · {audible.length} 段</summary>
      <p>第一轨每 0.1 秒一个窗口，按均方根幅度 ≥ {sounds.threshold.toFixed(4)} 标记。边界可能落在窗口内。
        请试听确认是否为同一段对白、拟音或底乐。</p>
      {sounds.covered < row.end - 0.001 && <p>声音只测到 {clock(sounds.covered)} 秒，缺失区间未知。</p>}
      {pair && <p>最近一组起点 · 声能 {measure(pair.pulse.from)} · 局部变化 {measure(pair.action.from)} ·
        {soundOrder(pair.action.from, pair.pulse.from)}。相近不代表因果。</p>}
      <ol className="max-h-48 space-y-1 overflow-auto">
        {audible.map(p => <li key={p.from} className="border-t pt-1">
          {measure(p.from)} 至 {clock(p.to)} 秒 · 峰值 {p.peak.toFixed(3)} 在 {measure(p.peakAt)}
          {!p.entered && " · 选段起点已有声音，起声时间未知"}{p.openEnd && " · 末端未见回落"}
          {p.across.length > 0 && <p>能量窗口跨剪点 {p.across.map(clock).join("、")} 秒</p>}
          <button type="button" className={button} onClick={() => locate("sound", p.from, p.to)}>取声音时点</button>
        </li>)}
      </ol>
      {!audible.length && <p>本镜未测到超过阈值的声音区间。</p>}
      {cross.map(m => <p key={edit.marks.indexOf(m)}>我的跨镜标记 · {measure(m.from)} 至 {clock(m.to)} 秒 · {m.note}</p>)}
      {manual.map(m => {
        const nearby = edit.marks.filter(s => s.kind === "sound" && Math.abs(s.from - m.from) <= 1.2)
          .sort((a, b) => Math.abs(a.from - m.from) - Math.abs(b.from - m.from))[0];
        return nearby && <p key={edit.marks.indexOf(m)}>我的最近标记 · 动作 {measure(m.from)} 声音 {measure(nearby.from)}
          {soundOrder(m.from, nearby.from, 0.001)}</p>;
      })}
    </details>}
    <details>
      <summary>量测方法与限制</summary>
      <p>逐帧使用 32×32 缩图，亮度范围 0–255，反差取亮度标准差。平移在每轴正负两格内找相似纹理，
        右和下为正。补偿整体平移与亮度后定位局部变化。运动模糊、低帧率、光变与遮挡可能误导。
        分隔线只提示可能的漫画格子。调整剪点会重算线索，已写的标记保留原片时码。</p>
    </details>
    {method && <details data-testid="study-method">
      <summary>可讨论的拍摄方法 · 待你核对</summary>
      <p>{method.technique}</p><p>适用 · {method.condition}</p><p>反例 · {method.counterexample}</p>
      <button type="button" className={button} onClick={() => {
        if ((edit.technique || edit.condition || edit.counterexample) &&
            !window.confirm("替换当前技法、适用条件和反例？可撤销。")) return;
        change({ ...edit, ...method, confirmed: false });
      }}>填入本机方法草稿</button>
      <p>只填三项通用建议。请用自己的观察改写后再确认。</p>
    </details>}
    <label className="block">我的叙事分段说明 · 镜 {current + 1}
      <input className="input-field w-full" value={shot.narrative ?? ""} maxLength={240}
        placeholder="这一镜交代什么，哪些信息留到下一镜"
        onChange={e => change({ ...edit, shots: shots.map((s, i) => i === current ?
          { ...s, narrative: e.target.value } : s) })} />
    </label>
  </section>;
}
