import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import { evaluatePerformanceSheetState } from "@shared/performance-sheet";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { compileContactAction, contactLabels, sampleContactAction, type ContactActionPlan } from "@shared/contact-action";

import { contactSide, rememberContactSide } from "./contact-tail-direction";

const fps = 24;

/** Local inspection only. No shot mutation, approval, baking, or generation. */
export function ContactActionPreview({ shot, workspace }: { shot: Shot; workspace: ProjectWorkspace }) {
  const { visualPrompt, durationSec, performanceSheet, negativePrompt } = shot;
  const plan = useMemo(() => compileContactAction({ visualPrompt, durationSec, performanceSheet, negativePrompt }),
    [visualPrompt, durationSec, performanceSheet, negativePrompt]);
  const stale = useMemo(() => plan.relevant && plan.source === "sheet" &&
    evaluatePerformanceSheetState(workspace, shot).status === "needs_review", [plan, workspace, shot]);
  const description = [visualPrompt, ...(performanceSheet?.beats.map(b => b.action) ?? [])].join("，");
  const entry = description.split(/[，。；,;\n]/).filter(c => !/不|禁止|勿|下一镜|上一镜/.test(c))
    .map(c => c.match(/(?:手|指尖|指头|袖口)(?:部|指)?(?:由|自|从)(?:画面|画|屏幕|镜头)?(左|右)(?:侧|边)?(?:缓缓|慢慢|轻轻)?(?:入画|进入|伸入|伸进|探入)/)?.[1]).filter(Boolean);
  const specified = new Set(entry).size === 1 ? entry[0] : undefined;
  if (!plan.relevant) return null;
  if (stale) return <p className="text-[11px] text-amber-400" data-testid="contact-action-stale">
    表演单待复核。请先确认沿用或更新表演单，再查看 3D 局部预演。
  </p>;
  return <section data-testid="contact-action-preview" className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5 text-[11px] text-[var(--text-secondary)]">
    <div className="flex items-center justify-between gap-1">
      <strong className="text-[var(--text-primary)]">手与纸张 · 3D 局部预演</strong>
      <span>{plan.source === "sheet" ? "表演单节拍" : "镜头描述"} · {durationSec}s</span>
    </div>
    {plan.steps.length > 0 && <Player key={shot.id + shot.updatedAt + JSON.stringify(plan) + specified} shot={shot} plan={plan} specified={specified} />}
    {plan.gaps.map(g => <p className="mt-1 text-amber-400" key={g}>{g}</p>)}
  </section>;
}

function Player({ shot, plan, specified }: { shot: Shot; plan: ContactActionPlan; specified?: string }) {
  const [chosen, setChosen] = useState(() => contactSide(shot));
  const [left, setLeft] = useState(chosen ? chosen === "left" : plan.direction === "left" || (plan.direction !== "up" && specified === "左"));
  const canvas = useRef<HTMLCanvasElement>(null);
  const scene = useRef<{ draw: (t: number) => void; dispose: () => void } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const { durationSec } = plan;
  const state = sampleContactAction(plan, time);
  const current = useRef(0);
  useEffect(() => {
    let disposed = false;
    import("./contact-action-scene").then(({ createContactScene }) => {
      if (disposed || !canvas.current) return;
      scene.current = createContactScene(canvas.current, plan);
      scene.current.draw(current.current);
      setStatus("ready");
    }).catch(() => { if (!disposed) setStatus("error"); });
    return () => { disposed = true; scene.current?.dispose(); scene.current = null; };
  }, [plan]);
  useEffect(() => { current.current = time; scene.current?.draw(time); }, [time]);
  useEffect(() => {
    if (!playing) return;
    const started = performance.now(), from = current.current;
    let id: number;
    const tick = (now: number) => {
      const seconds = from + Math.max(0, now - started) / 1000;
      if (seconds >= durationSec) { setTime(durationSec); setPlaying(false); return; }
      setTime(Math.floor(seconds * fps) / fps);
      id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
  }, [playing, durationSec]);
  const seek = (t: number) => { setPlaying(false); setTime(Math.min(durationSec, Math.max(0, t))); };
  const button = "cursor-pointer p-1 rounded hover:bg-[var(--bg-hover)] disabled:opacity-40";
  return <>
    {plan.direction !== "up" && plan.steps.some(s => s.kind === "touch" || s.kind === "pinch") &&
      <div className="mt-2 flex flex-wrap items-center gap-1" role="group" aria-label="仅预演手部入画方向">
        {(["左", "右"] as const).map(side => <button type="button" key={side}
          data-testid={side === "左" ? "contact-hand-left" : "contact-hand-right"}
          aria-pressed={left === (side === "左")} onClick={() => {
            setLeft(side === "左");
            setChosen(undefined);
            rememberContactSide(shot);
          }}
          className={button + (left === (side === "左") ? " bg-teal-500/20 text-teal-400" : " bg-[var(--bg-hover)]")}>
          手从画{side}进入
        </button>)}
        <span>{specified ? "原文从画" + specified + "进入 · " : ""}切换可对照方向</span>
        {status === "ready" && plan.insert && !plan.gaps.length && plan.steps.some(s => s.kind === "pull") &&
          <button type="button" className="btn-secondary text-xs" data-testid="contact-tail-side"
            aria-pressed={!!chosen} onClick={() => {
              const side = chosen ? undefined : left ? "left" : "right";
              rememberContactSide(shot, side);
              setChosen(side);
            }}>{chosen ? "已选向" + (chosen === "left" ? "左" : "右") + "抽取 · 取消" : "将此方向用于末段补拍"}</button>}
      </div>}
    <div className="relative my-2 overflow-hidden rounded-md">
      <canvas ref={canvas} style={{ transform: left ? "scaleX(-1)" : undefined }}
        aria-label="纸页、手指和夹层的三维示意" className="block w-full aspect-[16/10]" />
      {status !== "ready" && <div className="absolute inset-0 grid place-content-center p-3">
        {status === "error" ? "三维画面不可用，请检查 WebGL。仍可核对下方节拍。" : "正在准备三维画面…"}
      </div>}
    </div>
    <div className="flex items-center gap-1">
      <button type="button" className={button} aria-label={playing ? "暂停局部预演" : "播放局部预演"}
        onClick={() => { if (time >= durationSec) setTime(0); setPlaying(!playing); }}>
        {playing ? <Pause size={15}/> : <Play size={15}/>}
      </button>
      <button type="button" className={button} disabled={time <= 0} aria-label="上一帧"
        onClick={() => seek((Math.ceil(time * fps - 1e-7) - 1) / fps)}><ChevronLeft size={14}/></button>
      <button type="button" className={button} disabled={time >= durationSec} aria-label="下一帧"
        onClick={() => seek((Math.floor(time * fps + 1e-7) + 1) / fps)}><ChevronRight size={14}/></button>
      <input type="range" aria-label="局部预演时间" className="min-w-0 flex-1 accent-teal-400"
        min={0} max={durationSec} step="any" value={time} onChange={e => seek(Number(e.target.value))}/>
      <span className="tabular-nums">{time.toFixed(2)}s</span>
    </div>
    <output className="my-1 block tabular-nums" aria-live="off">
      {Math.round(state.pageAngleDeg)}° · {state.pageContact === 1 ? "已触书页" : state.pinch === 1 ? "已夹紧" : state.contact === 1 ? "已触纸" : "未接触"}
      {plan.insert && " · 已抽 " + state.pullCm.toFixed(2) + " cm"}
      {state.exposureCm === 6 && " · 露出半张"}
    </output>
    <div className="flex flex-wrap gap-1">
      {plan.steps.map((step, i) => <button type="button" key={i} title={step.text}
        aria-pressed={state.active === step} onClick={() => seek(step.startSec)}
        className={button + (state.active === step ? " bg-teal-500/20 text-teal-400" : " bg-[var(--bg-hover)]")}>
        {step.startSec.toFixed(2)}s {contactLabels[step.kind]}
      </button>)}
    </div>
    <p className="mt-1 text-[var(--text-muted)]">24 帧/秒 · {plan.insert ? "示意纸长 12 cm，" + (plan.direction === "up" ? "向上" : left ? "向左" : "向右") + "抽取。" : ""}
      本地预演不上传。导出末段时可带入位移和选定方向，修改镜头后需重选。</p>
  </>;
}
