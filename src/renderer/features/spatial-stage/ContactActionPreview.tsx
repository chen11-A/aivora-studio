import { readingHint, tailWindow } from "@shared/reading-plan";
import { ContactFrameComparison } from "./ContactFrameComparison";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import { evaluatePerformanceSheetState } from "@shared/performance-sheet";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { compileContactAction, contactLabels, sampleContactAction, type ContactActionPlan } from "@shared/contact-action";
import { contactCheckpoints, contactProblems } from "./contact-motion";
import { studioSessionToken, useStudioStore } from "../../store/useStudioStore";
import { isPerformanceSheetDraftDirty } from "../storyboard/performance-sheet-draft-state";

import { contactLink, contactSide, rememberContactSide } from "./contact-tail-direction";

const fps = 24;
const handRule = (side: string) => `手部入画方向：手从画${side}进入`;
const isHandRule = (text: string) => text === handRule("左") || text === handRule("右");

/** Mirroring stays local until the author explicitly edits the saved sheet. */
export function ContactActionPreview({ shot, workspace }: { shot: Shot; workspace: ProjectWorkspace }) {
  const { visualPrompt, durationSec, performanceSheet, negativePrompt } = shot;
  const plan = useMemo(() => compileContactAction({ visualPrompt, durationSec, performanceSheet, negativePrompt }),
    [visualPrompt, durationSec, performanceSheet, negativePrompt]);
  const stale = useMemo(() => plan.relevant && plan.source === "sheet" &&
    evaluatePerformanceSheetState(workspace, shot).status === "needs_review", [plan, workspace, shot]);
  const rules = performanceSheet?.keepConstraints.filter(isHandRule) ?? [];
  const description = [visualPrompt, performanceSheet?.intent, performanceSheet?.openingState,
    ...(performanceSheet?.beats.map(b => b.action) ?? []), performanceSheet?.endingState,
    ...(performanceSheet?.keepConstraints.filter(k => !isHandRule(k)) ?? [])].join("，");
  const entry = description.split(/[，。；,;\n]/).filter(c => !/不|禁止|勿|下一镜|上一镜/.test(c))
    .flatMap(c => Array.from(c.matchAll(/(?:手|指尖|指头|袖口)(?:部|指)?(?:由|自|从)(?:画面|画|屏幕|镜头)?(左|右)(?:侧|边)?(?:缓缓|慢慢|轻轻)?(?:入画|进入|伸入|伸进|探入)/g), m => m[1]));
  const specified = rules.length === 1 ? (rules[0] === handRule("左") ? "左" : "右")
    : new Set(entry).size === 1 ? entry[0] : undefined;
  const session = studioSessionToken();
  function directionControl(left: boolean) {
    if (!performanceSheet || plan.source !== "sheet") return <span>请先保存表演单，才能应用入画方向。</span>;
    const side = left ? "左" : "右";
    const conflict = rules.length > 1 || entry.some(value => value !== side) ||
      new RegExp("(?:禁止|不要|不得|勿|不能|不可)[^，。；,;]{0,8}(?:从|由|自)(?:画面|画|屏幕|镜头)?" + side + "(?:侧|边)?(?:入画|进入|伸入|伸进|探入)").test(description);

    function change(remove: boolean) {
      const { workspace: ws, activeShotId, activeEpisodeId, saveState, editShot, showToast } = useStudioStore.getState();
      const current = ws?.shots.find(s => s.id === shot.id);
      if (!ws || !current?.performanceSheet || studioSessionToken() !== session ||
          ws.project.id !== workspace.project.id || activeShotId !== shot.id || activeEpisodeId !== shot.episodeId ||
          current.episodeId !== shot.episodeId || current.visualPrompt !== visualPrompt ||
          JSON.stringify(current.performanceSheet) !== JSON.stringify(performanceSheet) ||
          evaluatePerformanceSheetState(ws, current).status !== "ready") {
        showToast("镜头或表演单已变化，请重新核对入画方向");
        return;
      }
      if (saveState === "saving" || saveState === "error" || isPerformanceSheetDraftDirty(shot.id)) {
        showToast("请先保存当前修改，再调整入画方向");
        return;
      }
      if (remove ? rules.length !== 1 : conflict || rules.length > 0 || entry.length > 0) return;
      const sheet = current.performanceSheet;
      const keepConstraints = remove ? sheet.keepConstraints.filter(k => !isHandRule(k))
        : [...sheet.keepConstraints, handRule(side)];
      editShot({ shotId: shot.id, performanceSheet: { ...sheet, keepConstraints, updatedAt: new Date().toISOString() } });
    }
    return <div className="basis-full space-y-1">
      <p>只修改表演单的手部入画方向，纸张抽取方向沿用原稿。{rules.length === 1 && specified !== side && "请先撤回原约束再切换方向。"}</p>
      {conflict ? <p>入画方向与原稿冲突，请先核对画面描述和表演单。</p>
        : rules.length === 0 && entry.length === 0 ?
          <button type="button" data-testid="contact-hand-apply" className="text-teal-400" onClick={() => change(false)}>
            应用到表演单 · 手从画{side}进入
          </button> : null}
      {rules.length === 1 && <button type="button" data-testid="contact-hand-revert"
        className="text-teal-400 disabled:opacity-40" onClick={() => change(true)}>撤回约束 · {rules[0]}</button>}
    </div>;
  }
  if (!plan.relevant) return null;
  if (stale) return <p className="text-[11px] text-amber-400" data-testid="contact-action-stale">
    表演单待复核。请先确认沿用或更新表演单，再查看 3D 局部预演。
  </p>;
  return <section data-testid="contact-action-preview" className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5 text-[11px] text-[var(--text-secondary)]">
    <div className="flex items-center justify-between gap-1">
      <strong className="text-[var(--text-primary)]">手与纸张 · 3D 局部预演</strong>
      <span>{plan.source === "sheet" ? "表演单节拍" : "镜头描述"} · {durationSec}s</span>
    </div>
    {plan.insert && <div className="mt-1 space-y-1" data-testid="contact-intent">
      <p><strong>必要动作</strong> · {plan.steps.some(s=>s.kind==="pull")
        ? "看清纸从哪里来，同一次夹稳后跟手移动，核对抽向和末态。翻页露纸或只提角不足以证明抽出。"
        : "按原稿核对露纸与手指接触，未识别到的抽取不作推断。"}</p>
      {performanceSheet?.endingState && <p>原稿末态 · {performanceSheet.endingState}</p>}
      <p><strong>表演余地</strong> · {plan.variations?.length ? plan.variations.join("，")+"。" : ""}
        在原稿允许的范围内，轻重、迟疑和停顿可保留。滑脱后重夹要另看一次，不能据简模替实片判定。</p>
    </div>}
    {plan.steps.length > 0 && <Player key={JSON.stringify([session, shot.id, shot.updatedAt, shot.selectedVideoTakeId, shot.trimInSec, shot.trimOutSec, plan, specified, visualPrompt, performanceSheet])}
      shot={shot} workspace={workspace} plan={plan} specified={specified} directionControl={directionControl} />}
    {plan.gaps.map(g => <p className="mt-1 text-amber-400" key={g}>{g}</p>)}
  </section>;
}

function Player({ shot, workspace, plan, specified, directionControl }: { shot: Shot; workspace: ProjectWorkspace; plan: ContactActionPlan; specified?: string; directionControl: (left: boolean) => React.ReactNode }) {
  const [left, setLeft] = useState(plan.direction !== "up" && (contactSide(shot)
    ? contactSide(shot) === "left" : specified ? specified === "左" : plan.direction === "left"));
  const [chosen, setChosen] = useState(() => contactSide(shot));
  const canvas = useRef<HTMLCanvasElement>(null);
  const scene = useRef<ReturnType<typeof import("./contact-action-scene").createContactScene> | null>(null);
  const [visible, setVisible] = useState<{ inFrame: number; visible: number; handBlocked:number; pageBlocked:number; at: number } | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const { durationSec } = plan;
  const state = sampleContactAction(plan, time);
  const tail = tailWindow(shot);
  const issues = useMemo(()=>contactProblems(plan),[plan]);
  const stops = useMemo(()=>contactCheckpoints(plan),[plan]);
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
  useEffect(() => {
    current.current = time;
    scene.current?.draw(time);
    if (!playing && status === "ready" && plan.insert) {
      const sample = scene.current?.estimateVisibility();
      setVisible(sample ? { ...sample, at: time } : null);
    }
  }, [time, playing, status, plan.insert]);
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
  const seek = (t: number) => { if(t!==time && contactLink(shot)) rememberContactSide(shot,chosen);setPlaying(false); setTime(Math.min(durationSec, Math.max(0, t))); };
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
        <span>{specified ? "原文从画" + specified + "进入 · " : ""}镜像只影响预演</span>
        {directionControl(left)}
        {status === "ready" && plan.insert && !plan.gaps.length && !issues.length && plan.steps.some(s => s.kind === "pull") &&
          <div className="basis-full flex items-center gap-2" data-testid="contact-tail-side">
            <span>末段抽向 · 此简模会同步镜像书页和手，已有标定需重核</span>
            {(["left", "right"] as const).map(side =>
              <button key={side} type="button" className="btn-secondary text-xs" aria-pressed={chosen === side}
                onClick={() => {
                  const next = chosen === side ? undefined : side;
                  if (next) setLeft(next==="left");
                  rememberContactSide(shot, next);
                  setChosen(next);
                }}>{chosen === side ? "已选 · 再点取消" : ""}向{side === "left" ? "左" : "右"}抽取</button>)}
          </div>}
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
        onClick={() => { if(contactLink(shot)) rememberContactSide(shot,chosen); if (time >= durationSec) setTime(0); setPlaying(!playing); }}>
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
    {plan.insert && <div className="flex flex-wrap items-center gap-1" data-testid="contact-checkpoints">
      {stops.map(s=><button type="button" key={s.label} onClick={()=>seek(s.at)}
        className={button+" bg-[var(--bg-hover)]"} aria-pressed={Math.abs(time-s.at)<.001}>{s.label} {s.at.toFixed(2)}s</button>)}
      {issues.map(issue=><p key={issue} className="text-amber-400">{issue}</p>)}
    </div>}
    {tail && plan.insert && <>
      <button type="button" className={button} onClick={()=>seek(tail.lockUntilSec)}>
        查看抽出前夹点 · 源片第 {tail.locked-1} 帧
      </button>
      {tail.text && <p className="text-amber-400">{readingHint(shot)}</p>}
    </>}
    {status === "ready" && <ContactFrameComparison shot={shot} workspace={workspace} time={time} mirrored={left}
      side={issues.length || plan.gaps.length ? undefined : chosen}
      readGuide={()=>scene.current?.guide(left)}
      onRecall={(sec, mirror) => {
        seek(sec);
        if (left !== mirror) {
          setChosen(undefined);
          rememberContactSide(shot);
          setLeft(mirror);
        }
      }}
      playing={playing} capture={() => {
        seek(time);
        if (!scene.current || !canvas.current) return null;
        scene.current.draw(time);
        return canvas.current;
      }} />}
    <output className="my-1 block tabular-nums" aria-live="off">
      预演示意 · {Math.round(state.pageAngleDeg)}° · {state.pageContact === 1 ? "触书页" : state.pinch === 1 ? "夹紧" : state.contact === 1 ? "触纸" : "未接触"}
      {plan.insert && " · 模拟位移 " + state.pullCm.toFixed(2) + " cm"}
      {state.exposureCm === 6 && !plan.gaps.length && !issues.length && " · 简模露出半张，实际比例待核"}
      {plan.insert && <span className="block" data-testid="contact-visibility">
        {!playing && visible?.at === time
          ? `沙盘纸面采样 128 点 · 入框 ${visible.inFrame} · 手挡 ${visible.handBlocked} · 页挡 ${visible.pageBlocked} · 可见 ${visible.visible}（约占整纸 ${Math.round(visible.visible * 100 / 128)}%）`
          : "暂停可估计沙盘纸面可见程度"} · 此处只统计简模，目标帧可在真实帧对照中另标
      </span>}
    </output>
    <div className="flex flex-wrap gap-1">
      {plan.steps.map((step, i) => <button type="button" key={i} title={step.text}
        aria-pressed={state.active === step} onClick={() => seek(step.startSec)}
        className={button + (state.active === step ? " bg-teal-500/20 text-teal-400" : " bg-[var(--bg-hover)]")}>
        {step.startSec.toFixed(2)}s {contactLabels[step.kind]}
      </button>)}
    </div>
    <p className="mt-1 text-[var(--text-muted)]">24 帧/秒 · {plan.insert ? "示意纸长 12 cm，" + (plan.direction === "up" ? "向上" : left ? "镜像示意向左" : "示意向右") + "抽取。" : ""}
      镜像同步翻转夹点与位移，不改表演单。若手的入画侧和抽向相反，简模不能同时验证。本地动作代理只供核对，不用作写实尾图或烘焙输入。切镜或切换镜像后需重选末段抽向。</p>
  </>;
}
