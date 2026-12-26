import {
  STUDY_MARKS, STUDY_SHOTS, emptyStudyShot, mergeStudyShots, studyAt, studyInterval,
  type StudyEdit, type StudyMark, type StudyScan,
} from "@shared/reference-study";
import { useEffect, useRef, useState } from "react";
import { StudySignals } from "./StudySignals";
import { cutDelta } from "./study-coverage";

type TimelineProps = {
  scan: StudyScan; edit: StudyEdit;
  change: (next: StudyEdit) => void;
};

function StudyMarkers({ scan, edit, change, frame, seek, current }: TimelineProps & {
  frame: number; current: number; seek: (index: number, source?: number) => void;
}) {
  const [kind, setKind] = useState<StudyMark["kind"]>("action");
  const [from, setFrom] = useState(String(scan.times[0]));
  const [to, setTo] = useState(String(scan.times[1] ?? scan.end));
  const [note, setNote] = useState("");
  const [editing, setEditing] = useState<StudyMark>();
  const editingIndex = editing ? edit.marks.indexOf(editing) : -1;
  const first = Number(from), last = Number(to);
  const valid = from.trim() && to.trim() && Number.isFinite(first) && first >= scan.start &&
    Number.isFinite(last) && last <= scan.end && last > first && note.trim() && (editingIndex >= 0 || edit.marks.length < STUDY_MARKS);
  const remove = (id: number) => change({ ...edit, marks: edit.marks.filter((_, i) => i !== id) });
  function locate(track: StudyMark["kind"], start: number, end: number) {
    if ((editing || note) && !window.confirm("放弃标记编辑框中的草稿并取用建议时点？已保存的标记不变。")) return;
    setEditing(undefined);
    setKind(track);
    setFrom(String(start));
    setTo(String(end));
    setNote("");
    seek(studyAt(scan.times, start), start);
  }
  return <section className="space-y-2 border-t pt-2">
    <StudySignals scan={scan} edit={edit} change={change} current={current} seek={seek} locate={locate} />
    <h5 className="font-semibold">独立的动作和声音标记</h5>
    <p>标记按源片秒数保存，可跨镜头。请概括动作或声音变化，不录入原对白。</p>
    {(["action", "sound"] as const).map(track =>
      <div key={track} className="space-y-1">
        <strong>{track === "action" ? "画面动作" : "声音线"}</strong>
        {edit.marks.map((m, i) => ({ m, i })).filter(({ m }) => m.kind === track)
          .sort((a, b) => a.m.from - b.m.from).map(({ m, i }) =>
            <div className="flex flex-wrap items-center gap-1" key={i}>
              <button type="button" className="btn-secondary"
                onClick={() => seek(studyAt(scan.times, m.from), m.from)}>{m.from.toFixed(3)}–{m.to.toFixed(3)} 秒</button>
              <span className="min-w-0 flex-1 break-words">{m.note}</span>
              <button type="button" className="btn-secondary" onClick={() => {
                setEditing(m); setKind(m.kind); setFrom(String(m.from)); setTo(String(m.to)); setNote(m.note);
              }}>更正</button>
              <button type="button" className="btn-secondary" onClick={() => {
                if (editing === m) { setEditing(undefined); setNote(""); }
                remove(i);
              }}>移除</button>
            </div>)}
      </div>)}
    <div className="flex flex-wrap items-center gap-1">
      <select value={kind} aria-label="标记轨道" className="input-field"
        onChange={e => setKind(e.target.value as StudyMark["kind"])}>
        <option value="action">动作</option>
        <option value="sound" disabled={scan.audioState !== "decoded"}>声音</option>
      </select>
      <label>从 <input className="input-field w-24" type="number" step="any" value={from}
        onChange={e => setFrom(e.target.value)} /></label>
      <button type="button" className="btn-secondary" onClick={() => setFrom(String(scan.times[frame]))}>当前帧起</button>
      <label>到 <input className="input-field w-24" type="number" step="any" value={to}
        onChange={e => setTo(e.target.value)} /></label>
      <button type="button" className="btn-secondary" onClick={() => setTo(String(scan.times[frame + 1] ?? scan.end))}>
        包含当前帧</button>
    </div>
    <div className="flex flex-wrap gap-1">
      <input aria-label="事件观察" className="input-field min-w-0 flex-1" value={note} maxLength={240}
        placeholder="如，声音提前进入，画面仍停在听者" onChange={e => setNote(e.target.value)} />
      <button type="button" className="btn-secondary" disabled={!valid} onClick={() => {
        const mark = { kind, from: first, to: last, note: note.trim() };
        change({ ...edit, marks: editingIndex < 0 ? [...edit.marks, mark] :
          edit.marks.map((m, i) => i === editingIndex ? mark : m) });
        setEditing(undefined);
        setNote("");
      }}>{editingIndex < 0 ? "添加标记" : "更新标记"}</button>
      {editingIndex >= 0 && <button type="button" className="btn-secondary"
        onClick={() => { setEditing(undefined); setNote(""); }}>取消</button>}
    </div>
    {note && <p>添加后才会随笔记保存。选段内起点须早于终点，每段最多 {STUDY_MARKS} 条。</p>}
  </section>;
}

export function StudyTimeline({ scan, edit, change }: TimelineProps) {
  const [frame, setFrame] = useState(0);
  const audio = useRef<HTMLAudioElement>(null);
  const section = useRef<HTMLElement>(null);
  const [silentStart, setSilentStart] = useState<number | null>(null);
  const [withAudio, setWithAudio] = useState(false);
  const { times, images, differences, candidates } = scan;
  const { shots } = edit;
  const current = shots.findLastIndex(s => s.frame <= frame);
  const shot = shots[current]!;
  const interval = studyInterval(scan, shots, current);
  const cuts = cutDelta(scan, shots);
  const tick = times[frame]!;
  const end = times.length - 1;
  useEffect(() => {
    if (silentStart === null && !withAudio) return;
    const began = performance.now();
    let request = 0;
    const tickClock = (now: number) => {
      if (!section.current?.closest("details")?.open || document.hidden) {
        audio.current?.pause();
        setSilentStart(null);
        setWithAudio(false);
        return;
      }
      const seconds = silentStart !== null
        ? silentStart + (now - began) / 1000 : scan.start + (audio.current?.currentTime ?? 0);
      setFrame(studyAt(times, seconds));
      if (seconds >= scan.end) {
        audio.current?.pause();
        setSilentStart(null);
        setWithAudio(false);
      } else request = requestAnimationFrame(tickClock);
    };
    request = requestAnimationFrame(tickClock);
    return () => cancelAnimationFrame(request);
  }, [silentStart, withAudio, times, scan.start, scan.end]);
  let peak = interval.first;
  for (let i = interval.first + 1; i < interval.next; i++) {
    if (peak === interval.first || differences[i]! > differences[peak]!) peak = i;
  }
  const merged = mergeStudyShots(shots, current);
  const canMove = current > 0 && shot.frame !== frame;
  const editShot = (value: Partial<typeof shot>) => {
    change({ ...edit, shots: shots.map((s, i) => i === current ? { ...s, ...value } : s) });
  };
  function seek(index: number, source = times[index]!) {
    setSilentStart(null);
    setWithAudio(false);
    setFrame(index);
    const player = audio.current;
    if (player && player.readyState >= 1) {
      player.pause();
      player.currentTime = Math.min(Math.max(0, source - scan.start), player.duration);
    }
  }
  let scene = 0;
  return <section className="space-y-2" ref={section}>
    <h5 className="font-semibold">源片 {scan.start.toFixed(3)}–{scan.end.toFixed(3)} 秒 · {times.length} 个解码帧</h5>
    {scan.warning && <p role="alert" className="text-amber-400">{scan.warning}</p>}
    <p>画面变化来自相邻帧的缩图色差，突变只提示可能的剪点。闪白、推拉可能误报，渐变可能漏报。
      关键帧默认取时间中点，手选帧越过新切点后回到自动。场景由你划分，可含多个镜头。</p>
    <div className="flex max-h-56 flex-wrap gap-1 overflow-auto" aria-label="镜头与场景">
      {shots.map((s, i) => {
        if (s.scene) scene++;
        const slot = studyInterval(scan, shots, i);
        return <button type="button" key={s.frame} aria-pressed={i === current}
          className={"rounded border p-1 text-left " + (i === current ? "border-cyan-400" : "border-white/15")}
          onClick={() => seek(slot.first)}>
          <img className="h-16 w-28 object-contain" src={images[slot.key]} alt={"镜头 " + (i + 1) + " 关键帧"} />
          <span className="block">场 {scene} · 镜 {i + 1}{s.scene ? " · 起" : ""}</span>
          <span className="block">{slot.start.toFixed(3)}–{slot.end.toFixed(3)}</span>
        </button>;
      })}
    </div>
    <div className="flex flex-wrap items-center justify-center gap-2">
      <img className="max-h-72 max-w-full" alt={"选段第 " + (frame + 1) + " 帧"} src={images[frame]} />
      <div className="space-y-1">
        <p>源片 {tick.toFixed(6)} 秒 · 选段第 {frame + 1} 帧</p>
        <p>选段解码 PTS {(tick - scan.start).toFixed(6)} 秒 · 加上选段起点换算源片时间</p>
        <p>{frame ? "前帧色差 " + differences[frame]!.toFixed(1) + " / 255" : "选段首帧"}
          {candidates.includes(frame) ? " · 自动切点候选" : ""}</p>
        <div className="flex flex-wrap gap-1">
          <button type="button" className="btn-secondary" disabled={!frame} onClick={() => seek(frame - 1)}>上一帧</button>
          <button type="button" className="btn-secondary" disabled={frame === end} onClick={() => seek(frame + 1)}>下一帧</button>
        </div>
        <button type="button" className="btn-secondary" onClick={() => {
          audio.current?.pause();
          setWithAudio(false);
          setSilentStart(silentStart === null ? (frame === end ? times[0]! : tick) : null);
        }}>{silentStart === null ? "静音连看" : "暂停连看"}</button>
        <button type="button" className="btn-secondary" disabled={peak === interval.first || differences[peak] === 0}
          onClick={() => seek(peak)}>查镜内最大变化</button>
        <p>画面变化也可能来自机位或光照。</p>
        <div className="flex flex-wrap gap-1">
          <button type="button" className="btn-secondary" disabled={shot.keyframe === frame}
            onClick={() => editShot({ keyframe: frame })}>设为关键帧</button>
          <button type="button" className="btn-secondary" onClick={() => seek(interval.key)}>查看关键帧</button>
          {shot.keyframe !== undefined && <button type="button" className="btn-secondary"
            onClick={() => editShot({ keyframe: undefined })}>恢复自动</button>}
        </div>
      </div>
    </div>
    <input type="range" min={0} max={end} step={1} value={frame} className="w-full"
      aria-label="按解码帧定位" onChange={e => seek(Number(e.target.value))} />
    {scan.audio ? <>
      <p>原声第一轨 · 单声道试听，柱高为每 0.1 秒的均方根幅度。随音轨显示邻近帧，精确判断请逐帧。</p>
      <div className="flex h-9 items-end overflow-hidden" aria-hidden>
        {scan.rms.map((level, i) => <span key={i}
          className={"min-w-0 flex-1 " + (i === Math.floor((tick - scan.start) * 10) ? "bg-amber-400" : "bg-cyan-500")}
          style={{ height: Math.max(1, Math.sqrt(level) * 100) + "%" }} />)}
      </div>
      <audio ref={audio} controls preload="metadata" className="w-full" src={scan.audio}
        onPlay={() => { setSilentStart(null); setWithAudio(true); }}
        onPause={() => setWithAudio(false)}
        onEnded={() => setWithAudio(false)} />
    </> : <p>{scan.audioState === "absent" ? "源片没有音轨，已按无声片分析。" : "未能读取音轨，不能判定无声。"}</p>}
    <p>镜 {current + 1} · {interval.start.toFixed(3)}–{interval.end.toFixed(3)} 秒 ·
      {current === 0 ? "选段首镜" : candidates.includes(shot.frame) ? "检测切点" : "手动切点"}</p>
    <div className="flex flex-wrap items-center gap-1">
      <button type="button" className="btn-secondary" disabled={frame === shot.frame || shots.length >= STUDY_SHOTS}
        onClick={() => change({ ...edit, shots: [...shots.slice(0, current + 1),
          emptyStudyShot(frame), ...shots.slice(current + 1)] })}>从此帧拆镜</button>
      <button type="button" className="btn-secondary" disabled={!merged}
        onClick={() => { if (merged) change({ ...edit, shots: merged }); }}>并入前镜</button>
      <button type="button" className="btn-secondary" disabled={!canMove}
        onClick={() => editShot({ frame })}>将本镜起点后移到此</button>
      <button type="button" className="btn-secondary" disabled={frame === shot.frame || current + 1 >= shots.length}
        onClick={() => change({ ...edit, shots: shots.map((s, i) => i === current + 1 ? { ...s, frame } : s) })}>
        将下镜起点提前到此</button>
      <label><input type="checkbox" checked={shot.scene} disabled={!current}
        onChange={e => editShot({ scene: e.target.checked })} /> 本镜另起一场</label>
    </div>
    {current > 0 && !merged && <p>两镜笔记合并后超过 240 字，请先精简。</p>}
    <details data-testid="study-cut-delta">
      <summary>原始切点与当前剪点 · 相差两帧内 {cuts.shifts.length} 处 · 移除 {cuts.omitted.length} · 新增 {cuts.added.length}</summary>
      <p>按选段解码顺序一对一匹配，首帧不计。当前剪点含尚未修改的自动建议，数量不能当作识别准确率。</p>
      <div className="flex flex-wrap gap-1">
        {cuts.shifts.filter(s => s.auto !== s.author).map(s =>
          <button className="btn-secondary" key={"s" + s.auto} type="button" onClick={() => seek(s.author)}>
            原第 {s.auto + 1} 帧 → 第 {s.author + 1} 帧
          </button>)}
        {cuts.omitted.map(i => <button className="btn-secondary" key={"o" + i} type="button" onClick={() => seek(i)}>
          已移除 · 第 {i + 1} 帧</button>)}
        {cuts.added.map(i => <button className="btn-secondary" key={"a" + i} type="button" onClick={() => seek(i)}>
          手动新增 · 第 {i + 1} 帧</button>)}
      </div>
    </details>
    <label className="block">镜 {current + 1} · 我观察到的画面
      <textarea value={shot.observation} maxLength={240} className="input-field w-full" rows={2}
        placeholder="如，手停下后才切到对方" onChange={e => editShot({ observation: e.target.value })} /></label>
    <label className="block">我对这一剪点的推断
      <textarea value={shot.hypothesis} maxLength={240} className="input-field w-full" rows={2}
        placeholder="如，留出辨认动作的时间" onChange={e => editShot({ hypothesis: e.target.value })} /></label>
    <StudyMarkers scan={scan} edit={edit} change={change} current={current} frame={frame} seek={seek} />
  </section>;
}
