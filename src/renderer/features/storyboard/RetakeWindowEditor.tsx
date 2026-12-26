import { useState } from "react";
import { retakeWindowIssue, type RetakeChoice, type RetakeWindow } from "@shared/retake-window";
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
  const [busy, wait] = useState(false);
  const request = { projectId: workspace.project.id, shotId: shot.id, sourceTakeId: visualTake?.id,
    sourceDigest: visualTake?.mediaSha256, inSec: retakeIn, outSec: retakeOut };
  const input = getDesktopClient();
  const disabled = busy || busyKey !== null || shot.locked || visualTake?.kind !== "video" ||
    !Number.isFinite(retakeIn) || !Number.isFinite(retakeOut) || retakeIn < 0 || retakeOut <= retakeIn;
  async function read(target?: number) {
    if (disabled) return;
    wait(true); report(""); display(undefined);
    if (target === undefined) select(undefined);
    else seek(target);
    try {
      const result = await input.retakeVideoSegment({ ...request, retakeStep: target !== undefined && choice
        ? { kind: "view", token: choice.token, frame: target } : { kind: "pick" } });
      if (!result.ok) report(result.message);
      else if (result.choice) {
        select(result.choice);
        seek(1);
        setWindow({ first: 0, actionFirst: 0, actionLast: 0 });
      } else if (result.frameUrl && target !== undefined) display({ frame: target, src: result.frameUrl });
      else report("补片信息不完整，请重新选择。");
    } catch (error) {
      report(error instanceof Error ? error.message : "补片读取失败，请重新选择。");
    } finally { wait(false); }
  }
  const issue = choice && retakeWindowIssue(choice.frames, choice.length, window);
  const labels = { actionFirst: "必保首帧", actionLast: "必保末帧", first: "补片起帧" };
  return <fieldset disabled={disabled} className="w-full space-y-2">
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
          value={window[k] || ""} onChange={e => setWindow({ ...window, [k]: Number(e.target.value) })} /></label>
        {still && <button type="button" onClick={() => setWindow({ ...window, [k]: still.frame })}>用第 {still.frame} 帧</button>}
      </div>)}
      {issue ? <p role="status">{issue}</p> : <p>原速取补片 {window.first}–{window.first + choice.length - 1} 帧。
        舍去开头 {window.first - 1} 帧、结尾 {choice.frames - window.first - choice.length + 1} 帧。请核对两个接点。</p>}
      <button type="button" className="btn-primary" disabled={!!issue} onClick={() => {
        if (issue || disabled) return;
        select(undefined);
        void runAction("retake", () => input.retakeVideoSegment({ ...request,
          retakeStep: { kind: "commit", token: choice.token, window } }));
      }}>确认原速替换并加入候选</button>
    </>}
  </fieldset>;
}
