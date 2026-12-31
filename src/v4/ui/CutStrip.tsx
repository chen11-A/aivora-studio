import { useLayoutEffect, useRef, useState } from "react";
import type { Snapshot } from "../app/contracts";
import { currentDirectorProposal } from "../film";
import type { RenderPlan } from "../timeline";
import { acceptsRender } from "./render-identity";
import { formatTimecode } from "./timecode";

interface Props {
  snapshot: Snapshot;
  plan: RenderPlan;
  disabled: boolean;
  show(clipId: string, frame: number): void;
}
interface Sample {
  ticket: number;
  clipId: string;
  number: number;
  frame: number;
  label: string;
  url: string;
}

function selectedFrames(snapshot: Snapshot, plan: RenderPlan, from: number, to: number) {
  const shots = currentDirectorProposal(snapshot.film)?.shots;
  if (!shots?.length) throw Error("请先采用当前剧本的分镜方案。");
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to > shots.length || to - from >= 6)
    throw Error("请按分镜编号选择连续的 1 至 6 镜，止镜不能早于起镜。");
  const selected = new Map(shots.slice(from - 1, to).map((shot, i) => [shot.id, from + i]));
  const spans = plan.videoSpans.flatMap((span, index) => {
    const number = selected.get(span.shotId ?? span.clipId);
    return number === undefined ? [] : [{span, index, number}];
  });
  const missing = [...selected.values()].filter(n => !spans.some(s => s.number === n));
  if (missing.length) throw Error("主时间线缺少第 " + missing.join("、") + " 镜的片段。");
  if (spans.length > 10) throw Error("所选镜头剪成了超过 10 段，请缩小选镜范围。");
  return spans.flatMap(({span, index, number}, i) => {
    const previous = spans[i - 1];
    const first = span.outputStartFrame;
    const last = first + span.outputFrames - 1;
    if (previous && previous.index + 1 !== index) throw Error("所选镜头之间夹有其他片段，请缩小范围。");
    if (previous && previous.span.outputStartFrame + previous.span.outputFrames !== first)
      throw Error("所选片段之间存在空隙或重叠，无法连续取帧。");
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last < first ||
        last >= plan.totalFrames || !snapshot.assets.some(asset => asset.id === span.assetId && asset.kind === "video"))
      throw Error("第 " + number + " 镜缺少有效的视频或画面范围。");
    return [first, first + Math.floor(span.outputFrames / 2), last].map((frame, j) =>
      ({clipId: span.clipId, number, frame, label: ["首", "中", "末"][j]!}));
  });
}

export function CutStrip({snapshot, plan, disabled, show}: Props) {
  const count = currentDirectorProposal(snapshot.film)?.shots.length ?? 0;
  const [from, setFrom] = useState("1");
  const [to, setTo] = useState(String(Math.min(3, count || 3)));
  const [samples, setSamples] = useState<Sample[]>([]);
  const [error, setError] = useState("");
  const [total, setTotal] = useState(0);
  const ticket = useRef(0);
  useLayoutEffect(() => () => { ticket.current++; }, []);
  function reset() {
    ticket.current++;
    setSamples([]);
    setTotal(0);
    setError("");
  }
  async function collect() {
    if (disabled || total) return;
    reset();
    const current = ticket.current;
    try {
      const frames = selectedFrames(snapshot, plan, Number(from), Number(to));
      setTotal(frames.length);
      // Publish each as it arrives. The local preview cache keeps fewer than 30 URLs.
      const urls = new Map<number, string>();
      for (const entry of frames) {
        let url = urls.get(entry.frame);
        if (!url) {
          const result = await window.aivoraV4.request({kind:"frame", projectId:snapshot.project.id,
            revision:snapshot.revision, frame:entry.frame});
          if (ticket.current !== current) return;
          if (result.kind !== "frame" || !acceptsRender(snapshot, result) || entry.frame !== result.frame)
            throw Error("返回的画面与当前工程、修订或主帧不符，请重新取帧。");
          url = result.url;
          urls.set(entry.frame, url);
        }
        const sample = {...entry, url, ticket:current};
        setSamples(prior => [...prior, sample]);
      }
    } catch (cause) {
      if (ticket.current === current) {
        setSamples([]);
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (ticket.current === current) setTotal(0);
    }
  }
  return <section className="stack-8" data-testid="cut-strip">
    <div className="row wrap">
      <label className="field">起镜<input type="number" min={1} max={count} step={1} value={from} disabled={disabled}
        onChange={e => {reset(); setFrom(e.target.value);}}/></label>
      <label className="field">止镜<input type="number" min={1} max={count} step={1} value={to} disabled={disabled}
        onChange={e => {reset(); setTo(e.target.value);}}/></label>
      <button type="button" disabled={disabled || !!total || !count} onClick={() => void collect()}>按剪辑顺序看首中末帧</button>
      {!!total && <button type="button" onClick={reset}>停止取帧（{samples.length}/{total}）</button>}
    </div>
    <small>按分镜编号选 1 至 6 镜，最多 10 段。点击画面定位主时间线。请再带原声原速连看，核对动作和接缝。</small>
    {error && <p role="alert">{error}</p>}
    {!!samples.length && <div style={{display:"grid", gridTemplateColumns:"repeat(3, minmax(0, 1fr))", gap:6, maxHeight:420, overflow:"auto"}}>
      {samples.map(sample => <button type="button" key={JSON.stringify([sample.clipId, sample.label, sample.url])}
        style={{display:"grid", minWidth:0, gap:4, whiteSpace:"normal", height:"auto"}} disabled={disabled}
        onClick={() => show(sample.clipId, sample.frame)}>
        <img src={sample.url} style={{width:"100%", maxHeight:128, objectFit:"contain"}}
          alt={"第 " + sample.number + " 镜" + sample.label + "帧"}
          onError={() => {if (ticket.current === sample.ticket) setError("本地缩略图读取失败，请重新取帧。");}}/>
        <span>镜 {sample.number} · {sample.label} · {formatTimecode(sample.frame, plan.frameRate)} · 主帧 {sample.frame}（从 0 计）</span>
      </button>)}
    </div>}
  </section>;
}
