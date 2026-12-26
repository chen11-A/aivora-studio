import { ObservationSchema, type ReviewObservation } from "@shared/types/candidate-video-review";

export type MomentDraft = Omit<ReviewObservation, "at"> & { at: string };

type Props = {
  rows: ReviewObservation[];
  entry?: MomentDraft;
  onChange: (rows: ReviewObservation[], entry?: MomentDraft) => void;
  seek: (at: number) => void;
  start: number;
  end: number;
  disabled: boolean;
};

export function ObservedMoments({ rows, onChange, seek, start, end, disabled, entry: input }: Props) {
  const draft: MomentDraft = input ?? { at: String(start), dimension:"动作", finding:"未知", voice:"未判定", detail:"" };
  const { at, dimension, finding, voice, detail } = draft;
  const edit = (patch: Partial<MomentDraft>) => onChange(rows, { ...draft, ...patch });
  const entry = ObservationSchema.safeParse({ dimension, finding, at: Number(at), detail,
    voice: dimension === "声音" ? voice : "未判定" });
  const inRange = Boolean(at.trim()) && Number(at) >= start && Number(at) < end;
  return <details data-testid="observed-moments">
    <summary>记下实际画面与声音 · {rows.length} 处</summary>
    <p>按源片秒数定位。先看身份、接触、运动和遮挡，再听声音。未记录的维度不作判断。此处听到的声音不代表最终混音。</p>
    <ol>{rows.map((o, i) => <li key={i}>
      <button type="button" className="btn-secondary" onClick={() => seek(o.at)}>{o.at.toFixed(3)} 秒</button>
      {" "}{o.dimension} · {o.finding} {o.dimension === "声音" && o.voice} · {o.detail}{" "}
      <button type="button" disabled={disabled} onClick={() => onChange(rows.filter((_, n) => n !== i), input)}>移除</button>
    </li>)}</ol>
    <fieldset disabled={disabled} className="flex flex-wrap items-center gap-1 py-2">
      <label>源片秒 <input type="number" step="any" min={start} className="input-field w-20"
        value={at} onChange={e => edit({at:e.target.value})} /></label>
      <button type="button" disabled={!inRange} className="btn-secondary" onClick={() => seek(Number(at))}>定位</button>
      <select aria-label="实见维度" className="input-field" value={dimension}
        onChange={e => edit({dimension:ObservationSchema.shape.dimension.parse(e.target.value)})}>
        {ObservationSchema.shape.dimension.options.map(v => <option key={v}>{v}</option>)}
      </select>
      {dimension === "声音" && <select aria-label="发声位置" className="input-field" value={voice}
        onChange={e => edit({voice:ObservationSchema.shape.voice.parse(e.target.value)})}>
        {ObservationSchema.shape.voice.options.map(v => <option key={v}>{v}</option>)}
      </select>}
      <select aria-label="实见判断" className="input-field" value={finding}
        onChange={e => edit({finding:ObservationSchema.shape.finding.parse(e.target.value)})}>
        {ObservationSchema.shape.finding.options.map(v => <option key={v}>{v}</option>)}
      </select>
      <input className="input-field w-full" aria-label="实际观察" maxLength={180} value={detail}
        onChange={e => edit({detail:e.target.value})} placeholder={dimension === "声音" ?
          "谁在说话、嘴是否可见、是否听到纸响" : "如指尖向上，纸随手掀起，压页边不可见"} />
      {!inRange && <span>需要在 {start.toFixed(3)} 秒至 {end.toFixed(3)} 秒之间，不能落到出点。</span>}
      <button type="button" disabled={!entry.success || !inRange || rows.length >= 24} className="btn-secondary"
        onClick={() => { if (entry.success) onChange([...rows, entry.data], {...draft,detail:""}); }}>
        加入本次审片
      </button>
      <span>随逐拍结论一起保存，最多 24 处。</span>
    </fieldset>
  </details>;
}
