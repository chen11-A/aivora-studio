import { useState } from "react";
import { trialAttempts } from "@shared/retake-trials";
import { retakeJoints } from "@shared/retake-ranking";
import type { RetakeCue, RetakeStep, RetakeTrial, RetakeTrials } from "@shared/retake-window";
import type { Take } from "@shared/types/domain";
import type { useShotV3ActionsPanel } from "./useShotV3ActionsPanel";

type Model = ReturnType<typeof useShotV3ActionsPanel>;
type Joint = { frame: number; base: boolean; src: string };
type Props = { model: Model; base: Take; scope: string; disabled: boolean; close: () => void };
const cueEvents = ["contact", "motion"] as const;
const cueName = { contact: "夹住或接触", motion: "开始带动" };

function trialRangeLabel(clip: RetakeTrial) {
  const { choice: c, window: w } = clip;
  return "V" + clip.version + " 第 " + w.first + "–" + (w.first + c.length - 1) + " 帧 → 底片第 " +
    c.targetFirst + "–" + (c.targetFirst + c.length - 1) + " 帧";
}

function TrialViewer({ data, clip, change, watched, markWatched, inspect, joints, submit }: {
  data: RetakeTrials; clip: RetakeTrial; change: (index: number) => void; watched: boolean;
  markWatched: () => void; inspect: () => void; joints: Joint[]; submit: () => void;
}) {
  const [checked, check] = useState(false);
  const [problem, report] = useState("");
  const { choice: c, window: w } = clip;
  return <div className="space-y-2">
    <p>本镜原速 {data.durationSec.toFixed(3)} 秒 · 共用{data.sound}。不使用补片声音。转场、叠字、配乐和跨镜混音请在剪辑页连看。</p>
    <div className="flex flex-wrap gap-1">{data.clips.map((item,i) =>
      <button type="button" key={item.choice.token} aria-pressed={item === clip}
        className={item === clip ? "btn-primary" : "btn-secondary"}
        onClick={() => change(i)}>试排 {i + 1} · {item.style}</button>)}</div>
    {data.clips.length === 2 && (data.clips[0]!.takeId !== data.clips[1]!.takeId ||
      data.clips[0]!.attemptId !== data.clips[1]!.attemptId) &&
      <p>两案来自不同表演，差异可能还包括动作速度、手势和姿态，不能单独归因于停顿。</p>}
    <p>{clip.action} · 第 {clip.attemptNumber} 次尝试{clip.limited ? "（仅限单独获批片段）" : ""}。
      {trialRangeLabel(clip)}，每秒 {c.fps} 帧。帧号从 1 数，含两端。</p>
    <video className="w-full max-h-80 bg-black" aria-label={clip.style + "原速试排"} controls
      controlsList="nodownload noplaybackrate" playsInline disablePictureInPicture preload="metadata" src={clip.videoUrl}
      onRateChange={e => { if (e.currentTarget.playbackRate !== 1) e.currentTarget.playbackRate = 1; }}
      onError={() => report("本机无法播放这次试排，请撤销后检查视频解码。")}
      onEnded={e => {
        const played = e.currentTarget.played;
        if (played.length === 1 && played.start(0) < .5 / c.fps && played.end(0) >= data.durationSec - .5 / c.fps) {
          report(""); markWatched();
        } else report("还有跳过的画面，请从头完整播放再核对接点。");
      }}/>
    {problem && <p role="alert">{problem}</p>}
    <p>请先看清动作起因、停顿与结果，再核对方向和纸响。一次完整尝试需保留补片 {w.actionFirst}–{w.actionLast} 帧。
      接触 {clip.contact}，带动 {clip.motion}。{w.anchors?.length
        ? "手标声点 " + w.anchors.map(pair => pair.source + "→" + (c.targetFirst - 1 + pair.target)).join("、") +
          "。只核到音轨样本覆盖，是否有声、是否对点需实听。"
        : "未标硬声点，需实听。"}</p>
    <button type="button" className="btn-secondary" disabled={!watched}
      onClick={() => { check(false); inspect(); }}>完整播放后复看接点</button>
    {!!joints.length && <div className="grid grid-cols-2 gap-1">
      {joints.map(j => <figure key={String(j.base) + j.frame}>
        <img src={j.src} className="max-h-48 w-full object-contain" alt={j.base ? "保留底片" : "选中动作"}/>
        <figcaption>{j.base ? "底片" : "补片"}第 {j.frame} 帧</figcaption>
      </figure>)}
    </div>}
    <label className="block"><input type="checkbox" disabled={!watched || !joints.length} checked={checked}
      onChange={e => check(e.target.checked)}/> 已核对本次动作完整、原声时点、方向速度、衣袖和遮挡、出入态与角色知情连续</label>
    <button type="button" className="btn-primary" disabled={!checked || !watched || !joints.length}
      onClick={submit}>确认将“{clip.style}”合成为新候选</button>
    <p>只追加候选，原选版与原声不变。采用前还需审片并连看邻镜。</p>
  </div>;
}

export function RetakeTrialEditor({ model, base, scope, disabled, close }: Props) {
  const { workspace: ws, shot, retakeIn: inSec, retakeOut: outSec, client, runAction } = model;
  const items = ws.takes.filter(t => t.shotId === shot.id && t.kind === "video" && t.id !== base.id)
    .map(t => ({ t, ...trialAttempts(ws.project.id, shot, t, base) }));
  const actions = [...new Set(items.flatMap(item => item.list.map(a => a.action)))];
  const [selected, setAction] = useState(actions[0] ?? "");
  const [omitted, omit] = useState<string[]>([]);
  const [frames, update] = useState({ contact: "", motion: "" });
  const [data, show] = useState<RetakeTrials>();
  const [active, select] = useState(0);
  const [watched, mark] = useState(false);
  const [joints, preview] = useState<Joint[]>([]);
  const [busy, wait] = useState(false);
  const [notice, report] = useState("");
  const clip = data?.clips[active];
  const sources = items.filter(i => !omitted.includes(i.t.id) && i.list.some(a => a.action === selected))
    .map(({t}) => ({ takeId:t.id, sha:t.mediaSha256!.toLowerCase(), revision:t.candidateReview!.revision, confirmedLocalUse:true as const }));
  const request = (retakeStep: RetakeStep) => client.retakeVideoSegment({ projectId:ws.project.id,
    shotId:shot.id, sourceTakeId:base.id, sourceDigest:base.mediaSha256, inSec, outSec, retakeStep });
  function change(index: number) {
    select(index); mark(false); preview([]); report("");
  }
  async function perform(job: () => Promise<void>) {
    if (busy) return;
    wait(true); report("");
    try { await job(); }
    catch (error) { report(error instanceof Error ? error.message : "试排未完成，请重读版本。"); }
    finally { wait(false); }
  }
  function start() {
    void perform(async () => {
      const cues: RetakeCue[] = cueEvents.filter(event => frames[event] !== "")
        .map(event => ({ event, baseFrame:Number(frames[event]) }));
      const res = await request({kind:"rehearse", sources, scope, action:selected, cues});
      if (!res.ok || !res.trials?.clips.length) return report(res.message);
      change(0); show(res.trials);
    });
  }
  function discard() {
    if (!data) return;
    void perform(async () => {
      const tokens = data.clips.map(c => c.choice.token);
      show(undefined); change(0);
      const result = await request({ kind:"discard", tokens });
      report(result.message);
    });
  }
  function inspect() {
    if (!clip || !watched) return;
    const { choice: c, window: w } = clip;
    preview([]);
    void perform(async () => {
      const result: Joint[] = [];
      for (const joint of retakeJoints(w.first, c.length, c.targetFirst, c.baseFrames!, c.previewRange)) {
        const still = await request({ kind:"view", token:c.token, ...joint });
        if (!still.ok || !still.frameUrl) return report(still.message);
        result.push({ ...joint, src: still.frameUrl });
      }
      preview(result);
    });
  }
  function submit() {
    if (!clip || !watched || !joints.length || disabled || busy) return;
    show(undefined); change(0);
    void runAction("retake", () => request({ kind:"commit", token:clip.choice.token, window:clip.window,
      watchedTrial:true, checkedContinuity:true }));
  }
  return <fieldset className="w-full space-y-2 text-xs" disabled={busy || disabled}>
    <legend>本镜动作试排 · 只读</legend>
    {!data ? <>
      <p>以 V{base.versionNumber} 为底片，仅替换原片 {inSec}–{outSec} 秒，结束点不含在内。保留前后画面与本镜声音，不加速、不补帧。</p>
      {actions.length ? <label>按已核动作查找 <select className="aivora-input max-w-full" value={selected}
        onChange={e => { setAction(e.target.value); omit([]); update({ contact:"", motion:"" }); report("已切换动作，请按本次动作重新核对声点。"); }}>
        {actions.map(label => <option key={label}>{label}</option>)}</select></label> :
        <p>没有已核的成功尝试。请在 A/B 审片中按次标出完整动作和前导停顿，保存结论。未知或滑脱不会当作成功。</p>}
      <ul className="space-y-1 max-h-48 overflow-auto">{items.map(({ t, issue, list, limited }) => {
        const attempts = list.filter(a => a.action === selected);
        return <li key={t.id}>
          {!attempts.length ? <span>V{t.versionNumber} · {issue ?? "没有同名的完整动作"}</span> :
            <label><input type="checkbox" checked={!omitted.includes(t.id)} onChange={e => omit(e.target.checked
              ? omitted.filter(id => id !== t.id) : [...omitted,t.id])}/> V{t.versionNumber} ·
              {limited && " 整版退回，仅限单独获批片段。"}{attempts.map(a => <span key={a.id} className="block pl-4">
                {a.start}–{a.end} 秒 · {a.pauseFrom == null ? "未标前导停顿" : "停顿自 " + a.pauseFrom + " 秒，" + a.pauseChoice}
                {a.localUse && " · 仅许可 " + a.localUse.from + "–" + a.localUse.to + " 秒"}
              </span>)}</label>}
        </li>;
      })}</ul>
      <p>可按底片原速帧号锁定声点，所有表演共用。无可信依据请留空。若两个声点要求不同起帧，保留原版并提示冲突。</p>
      <div className="flex flex-wrap gap-2">{cueEvents.map(event =>
        <label key={event}>{cueName[event]}对应底片第 <input className="aivora-input w-20" type="number"
          min={1} step={1} value={frames[event]} onChange={e => update({...frames,[event]:e.target.value})}/> 帧</label>)}</div>
      <button type="button" className="btn-primary" disabled={!sources.length}
        onClick={start}>确认本机使用勾选的 {sources.length} 版 · 只试排</button>
      <button type="button" className="btn-secondary" onClick={close}>返回手动选窗</button>
    </> : clip && <>
      <button type="button" className="btn-secondary" onClick={discard}>撤销试排 · 返回选段</button>
      <TrialViewer key={clip.choice.token} data={data} clip={clip}
        change={i => { if (active !== i) change(i); }} watched={watched} markWatched={() => mark(true)}
        inspect={inspect} joints={joints} submit={submit}/>
      <details>
        <summary>各次尝试的最佳窗口与排除原因</summary>
        <p>优先用同版同次动作对照，选两案接点色差之和最小的一组。无成对素材时分别排序，低分只表示画面颜色接近。要看另一版可撤销后只勾选它。</p>
        {data.ranked.map(p => <p key={JSON.stringify([p.style,p.takeId,p.attemptId])}>{p.style} · V{p.version}
          第 {p.attemptNumber} 次 · 第 {p.window.first} 帧起 · {p.rank.boundaries} 个接点平均色差 {p.rank.difference.toFixed(1)}</p>)}
        {data.gaps.map((gap,i) => <p key={i}>{gap}</p>)}
      </details>
      {data.clips.length < 2 && <p role="status">{data.gaps.join(" ")}</p>}
    </>}
    {busy && <p role="status">正在核对本机素材与试排范围…</p>}
    {notice && <p className="whitespace-pre-line" role="status">{notice}</p>}
  </fieldset>;
}
