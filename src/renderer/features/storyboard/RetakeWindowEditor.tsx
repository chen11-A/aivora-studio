import { useState } from "react";
import { alignedStarts, retakeWindowIssue, type RetakeChoice, type RetakeSource, type RetakeWindow } from "@shared/retake-window";
import { restrictedRetakeMessage, retakeJoints, retakeVisibility, visibleStarts } from "@shared/retake-ranking";
import { isRestrictedRetake } from "@shared/retake-credit";
import { RetakeSources, retakeBasis, type SavedWindow } from "./RetakeSources";
import { RetakeTrialEditor } from "./RetakeTrialEditor";
import { rehearsalScope } from "@shared/preview-timeline";
import { failedDeliveryReview } from "@shared/media-selection";
import { getDesktopClient } from "../../lib/desktop-client";
import type { useShotV3ActionsPanel } from "./useShotV3ActionsPanel";

type Model = ReturnType<typeof useShotV3ActionsPanel>;
export function RetakeWindowEditor({ model }: { model: Model }) {
  const { workspace, shot, retakeIn, retakeOut, visualTake, busyKey, runAction } = model;
  const [choice, select] = useState<RetakeChoice>();
  const [window, setWindow] = useState<RetakeWindow>({ first: 0, actionFirst: 0, actionLast: 0 });
  const [frame, seek] = useState(1);
  const [still, display] = useState<{ frame: number; src: string }>();
  const [message, report] = useState("");
  const [purpose, setPurpose] = useState("无对白动作");
  const [saved, remember] = useState<SavedWindow[]>([]);
  const [joints, preview] = useState<{base:boolean; frame:number; src:string}[]>([]);
  const [reviewed, confirm] = useState(false);
  const [busy, wait] = useState(false);
  const [trial, switchMode] = useState(false);
  const request = { projectId: workspace.project.id, shotId: shot.id, sourceTakeId: visualTake?.id,
    sourceDigest: visualTake?.mediaSha256, inSec: retakeIn, outSec: retakeOut };
  const input = getDesktopClient();
  const disabled = busy || busyKey !== null || shot.locked || visualTake?.kind !== "video" ||
    !Number.isFinite(retakeIn) || !Number.isFinite(retakeOut) || retakeIn < 0 || retakeOut <= retakeIn;
  function clearPreview() { preview([]); confirm(false); }
  function editWindow(next:RetakeWindow) {
    clearPreview();
    setWindow(next);
    if (choice) select({...choice, ranked:undefined});
    const source = choice?.source;
    if (source) remember(list => list.filter(v => v.purpose !== purpose || v.basis !==
      JSON.stringify([source.takeId, source.sha, source.revision])));
  }
  async function read(target?: number, source?: RetakeSource, prior?: RetakeWindow) {
    if (disabled) return;
    wait(true); report(""); display(undefined);
    if (target === undefined) { clearPreview(); select(undefined); }
    else seek(target);
    try {
      const result = await input.retakeVideoSegment({ ...request, retakeStep: target !== undefined && choice
        ? { kind: "view", token: choice.token, frame: target } : { kind: "pick", source } });
      if (!result.ok) report(result.message);
      else if (result.choice) {
        select(result.choice);
        seek(1);
        setWindow(prior ?? { first: 0, actionFirst: 0, actionLast: 0 });
        if (prior) await rank(result.choice, prior);
      } else if (result.frameUrl && target !== undefined) display({ frame: target, src: result.frameUrl });
      else report("补片信息不完整，请重新选择。");
    } catch (error) {
      report(error instanceof Error ? error.message : "补片读取失败，请重新选择。");
    } finally { wait(false); }
  }
  async function rank(current:RetakeChoice, range:RetakeWindow) {
    if (disabled) return;
    wait(true); clearPreview(); report("");
    try {
      const result = await input.retakeVideoSegment({...request, retakeStep:{kind:"rank", token:current.token, window:range}});
      const best = result.choice?.ranked?.[0];
      if (!result.ok || !result.choice || !best) { report(result.message); return; }
      const next = {...range, first:best.first};
      select(result.choice);
      setWindow(next);
      const t = workspace.takes.find(t => t.id === current.source?.takeId);
      if (t) {
        const basis = retakeBasis(t);
        remember(list => [...list.filter(v => v.purpose !== purpose || v.basis !== basis),
          { window:next, rank:best, basis, purpose }]);
      }
    } catch (error) {
      report(error instanceof Error ? error.message : "未得到可信接缝排序。");
    } finally { wait(false); }
  }
  async function inspect() {
    if (disabled || !choice || !choice.baseFrames) return;
    wait(true); clearPreview(); report("");
    try {
      const rows = [];
      for (const item of retakeJoints(window.first, choice.length, choice.targetFirst, choice.baseFrames)) {
        const result = await input.retakeVideoSegment({...request, retakeStep:{kind:"view", token:choice.token, ...item}});
        if (!result.ok || !result.frameUrl) { report(result.message); return; }
        rows.push({...item, src:result.frameUrl});
      }
      preview(rows);
    } catch (error) {
      report(error instanceof Error ? error.message : "读取接点失败。");
    } finally { wait(false); }
  }
  const visible = choice && visibleStarts(shot, choice, window);
  const automatic = choice && visibleStarts(shot, choice, window, workspace.shots);
  const issue = choice && (retakeWindowIssue(choice.frames, choice.length, window) || visible?.problem ||
    (visible && (window.first < visible.low || window.first > visible.high)
      ? "这个起帧会让必保动作被本镜裁点截断。请从 " + visible.low + "–" + visible.high + " 帧选择。" : null));
  const bounds = choice && alignedStarts(choice.frames, choice.length, window);
  const pairs = window.anchors ?? [];
  const labels = { actionFirst: "必保首帧", actionLast: "必保末帧", first: "补片起帧" };
  if (failedDeliveryReview(visualTake)) return <p role="status">已采用的底片需返修。请先复审通过或换版，再做局部补拍。</p>;
  if (visualTake && isRestrictedRetake(visualTake)) return <p role="status">{restrictedRetakeMessage}</p>;
  if (trial && visualTake) {
    const scope = rehearsalScope(workspace, shot.episodeId, shot.id);
    return <RetakeTrialEditor model={model} base={visualTake} key={scope} scope={scope}
      disabled={disabled} close={() => switchMode(false)} />;
  }
  return <fieldset disabled={disabled} className="w-full space-y-2">
    <button type="button" className="btn-secondary" onClick={() => {
      select(undefined); clearPreview(); report(""); switchMode(true);
    }}>按已核动作试排 · 比较停顿</button>
    {choice && <p>切换到动作试排会重新选窗，手动对齐点需按已核动作重新标记。</p>}
    {visualTake && <RetakeSources projectId={workspace.project.id} takes={workspace.takes}
      shot={shot} base={visualTake} pick={(source, prior) => void read(undefined, source, prior)}
      purpose={purpose} saved={saved} setPurpose={value => {
        if (value !== purpose) { select(undefined); clearPreview(); setPurpose(value); report(""); }
      }} />}
    <button type="button" className="btn-secondary" onClick={() => void read()}>
      {busy ? "读取中…" : choice ? "重新选择补片" : "选择补片并核对来源窗口"}
    </button>
    {message && <p role="alert">{message}</p>}
    {choice && <>
      <p className="break-all">{choice.label} · {choice.fps} 帧/秒 · 共 {choice.frames} 帧。
        底片目标 {choice.targetFirst}–{choice.targetFirst + choice.length - 1} 帧，共 {choice.length} 帧。</p>
      <p>帧号从 1 数，含两端。标出补片中夹住至停留等完整动作，再选起帧。只换画面，保留底片声音。</p>
      <div className="flex flex-wrap gap-1 items-center">
        <button type="button" disabled={frame <= 1} onClick={() => void read(frame - 1)}>上一帧</button>
        <input type="number" aria-label="补片查帧" className="aivora-input w-20" min={1} max={choice.frames}
          value={frame || ""} onChange={e => { seek(Number(e.target.value)); display(undefined); }} />
        <button type="button" className="btn-secondary" onClick={() => void read(frame)}>查看该帧</button>
        <button type="button" disabled={frame >= choice.frames} onClick={() => void read(frame + 1)}>下一帧</button>
      </div>
      {still && <img src={still.src} className="max-h-60 max-w-full" alt={"补片第 " + still.frame + " 帧"} />}
      {(["actionFirst", "actionLast", "first"] as const).map(k => <div key={k} className="flex items-center gap-2">
        <label>{labels[k]} <input type="number" min={1} max={choice.frames} className="aivora-input w-20"
          value={window[k] || ""} onChange={e => editWindow({ ...window, [k]: Number(e.target.value) })} /></label>
        {still && <button type="button" onClick={() => editWindow({ ...window, [k]: still.frame })}>用第 {still.frame} 帧</button>}
      </div>)}
      <details className="space-y-2">
        <summary>按底片声点对齐动作（可选，已标 {pairs.length} 处）</summary>
        <p>按原速底片的帧号标记听到的纸响、铃声等。这里只核对手动时点，不自动辨认声音。没有可信依据时请留空。</p>
        {pairs.map((pair,i) => {
          const change = (source: number, target: number) => editWindow({...window, anchors:
            pairs.map((v,j) => j === i ? {source, target} : v)});
          return <div className="flex flex-wrap gap-1" key={i}>
            <label>补片动作帧 <input className="aivora-input w-20" type="number" min={1} max={choice.frames}
              value={pair.source || ""} onChange={e => change(Number(e.target.value), pair.target)} /></label>
            <label>底片声点帧 <input className="aivora-input w-20" type="number" min={choice.targetFirst}
              max={choice.targetFirst + choice.length - 1} value={pair.target ? choice.targetFirst + pair.target - 1 : ""}
              onChange={e => change(pair.source, e.target.value ? Number(e.target.value) - choice.targetFirst + 1 : 0)}/></label>
            <button type="button" onClick={() => editWindow({...window, anchors:pairs.filter((_,j) => i !== j)})}>移除该点</button>
          </div>;
        })}
        <button type="button" className="btn-secondary" disabled={pairs.length >= 2} onClick={() =>
          editWindow({...window, anchors: [...pairs, {source: still?.frame ?? 0, target: 0}]})}>增加对齐点</button>
      </details>
      {bounds && !bounds.problem && <div>
        共有 {bounds.high - bounds.low + 1} 个原速窗口，起帧 {bounds.low}–{bounds.high}。
        {bounds.low === bounds.high && bounds.low !== window.first &&
          <button className="btn-secondary" type="button" onClick={() => editWindow({...window, first: bounds.low})}>
            用唯一可行起帧 {bounds.low}</button>}
        {automatic && <p>{automatic.problem ||
          "先避开裁点和预估转场，自动推荐范围为 " + automatic.low + "–" + automatic.high + " 帧。"}</p>}
        <button type="button" className="btn-secondary" disabled={!!automatic?.problem} onClick={() => void rank(choice, window)}>
          自动选段 · 按实际邻帧排序</button>
        {choice.ranked?.map(r => <button type="button" className="btn-secondary" key={r.first}
          aria-pressed={window.first === r.first} onClick={() => { clearPreview(); setWindow({...window, first:r.first}); }}>
          第 {r.first} 帧起 · {r.boundaries} 处接点平均色差 {r.difference.toFixed(1)}</button>)}
      </div>}
      {issue ? <p role="status">{issue}</p> : <p>原速取补片 {window.first}–{window.first + choice.length - 1} 帧。
        舍去开头 {window.first - 1} 帧、结尾 {choice.frames - window.first - choice.length + 1} 帧。请核对两个接点。</p>}
      {!issue && <>
        {retakeVisibility(workspace.shots, shot, choice, window).map(w => <p key={w} role="status">{w}</p>)}
        {automatic && (window.first < automatic.low || window.first > automatic.high) &&
          <p role="alert">所选动作靠近预估转场，请在实际剪回中复核淡黑或溶解遮挡。</p>}
        <p>只用一个原速窗口。夹持至牵动请整段标为必保，不跨版本内切。取窗合规不保证转场可见，采用前请连看前后镜，检查是否提早露出废帧。</p>
        <button type="button" className="btn-secondary" onClick={() => void inspect()}>预览选窗接点</button>
        {joints.length > 0 && <div className="grid grid-cols-2 gap-1">
          {joints.map(item => <figure key={String(item.base) + item.frame}>
            <img src={item.src} className="max-h-44 w-full object-contain" alt={item.base ? "保留底片" : "所选补片"} />
            <figcaption>{item.base ? "底片" : "补片"} 第 {item.frame} 帧</figcaption>
          </figure>)}
        </div>}
        {choice.source && <label><input type="checkbox" disabled={!joints.length}
          checked={reviewed} onChange={e => confirm(e.target.checked)} />
          已核实{purpose}、出入态、方向速度、衣袖遮挡和角色知情连续</label>}
      </>}
      <button type="button" className="btn-primary" disabled={!!issue || (!!choice.source && !reviewed)} onClick={() => {
        if (issue || disabled) return;
        select(undefined);
        void runAction("retake", () => input.retakeVideoSegment({ ...request,
          retakeStep: { kind: "commit", token: choice.token, window, checkedContinuity:reviewed } }));
      }}>确认原速替换并加入候选</button>
    </>}
  </fieldset>;
}
