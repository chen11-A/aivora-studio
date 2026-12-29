import { repairAdvice, repairOrder, repeatedRepair } from "@shared/repair-triage";
import { attemptIssue, attemptText } from "@shared/attempt-review";
import { ActionAttempts } from "./ActionAttempts";
import { RepairTriage } from "./RepairTriage";
import { observationIssue, observationText } from "@shared/observation-check";
import { ObservedMoments, type MomentDraft } from "./ObservedMoments";
import { useLayoutEffect, useRef, useState } from "react";
import { create } from "zustand";
import { DirectorAssistantPanel } from "../script/DirectorAssistantPanel";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";
import { captureWorkspaceReply, cleanIpcError, onStudioSessionReset, studioSessionToken } from "../../store/studio-session";
import {
  failedReview, mergeCandidateReviews, projectReview, storedVerdict, type Target, type Verdict,
} from "../../lib/candidate-review";
export { failedReview } from "../../lib/candidate-review";
import { reviewContext as context } from "@shared/candidate-review-context";
import { SaveCandidateReviewSchema } from "@shared/types/candidate-video-review";
import { resolveShotTrimWindow } from "@shared/media-selection";
import { getDesktopClient } from "../../lib/desktop-client";

function read(target: Target) {
  const { stamp, beats } = context(target);
  const review = projectReview(target);
  const stored = review?.verdict;
  return stored?.stamp === stamp && stored.marks.length === beats.length &&
    review?.blocked === stored.marks.includes("fail") ? stored : null;
}

type Fields = Pick<Verdict, "note" | "screening" | "viewing"> & {
  marks:string[]; attempts:NonNullable<Verdict["attempts"]>; observations:NonNullable<Verdict["observations"]>;
  entry?:MomentDraft;
};
type Draft = Fields & {
  projectId:string; episodeId:string; shotId:string; takeId:string; version:number; revision:number;
};

// Never persist unconfirmed observations or permissions, even in browser storage.
// The review key binds the media bytes, source version, cut, contract and revision.
const useDrafts = create<{rows:Map<string,Draft>}>(() => ({rows:new Map()}));
onStudioSessionReset(() => useDrafts.setState({rows:new Map()}));

function forget(key:string, submitted:Draft) {
  useDrafts.setState(state => {
    if (state.rows.get(key) !== submitted) return state;
    const rows = new Map(state.rows);
    rows.delete(key);
    return {rows};
  });
}

export function ReviewDraftNotice({ projectId, shot, activeKey }: Pick<Target,"projectId"|"shot"> & {activeKey?:string}) {
  const drafts = useDrafts(s => s.rows);
  const pending = [...drafts].filter(([key,d]) => key !== activeKey && d.projectId === projectId &&
    d.episodeId === shot.episodeId && d.shotId === shot.id);
  if (!pending.length) return null;
  return <details className="text-xs space-y-2" data-testid="review-draft-notice">
    <summary>本镜还有 {pending.length} 份未保存的审片草稿</summary>
    <p>只在本次打开作品期间保留。回到同版可续写。镜头要求、素材或审片版本变化后，原稿只供核对，授权不会转移。</p>
    {pending.map(([key,d]) => <details key={key}>
      <summary>V{d.version} · 审片修订 {d.revision} · 未保存</summary>
      <p>逐拍 {d.marks.map(m=>m==="pass"?"达标":m==="fail"?"需返修":"未判").join("、")}</p>
      <p className="whitespace-pre-wrap">{[d.note, observationText(d.observations), attemptText(d.attempts),
        d.entry?.detail && "尚未加入 · "+d.entry.at+" 秒 · "+d.entry.dimension+" · "+d.entry.finding+" · "+d.entry.detail,
        d.viewing && d.viewing.reason+" · "+d.viewing.order.map(o=>o.takeId).join(" → "), d.screening].filter(Boolean).join("\n")}</p>
      <button type="button" className="btn-secondary" onClick={() => {
        if (window.confirm("放弃这份未保存的审片草稿？已存审片记录不变。")) forget(key,d);
      }}>放弃这份草稿</button>
    </details>)}
  </details>;
}

function RepairDraft({ target, result }: { target: Target; result?: Verdict }) {
  const [open, setOpen] = useState(false);
  const workspace = useStudioStore(s => s.workspace);
  const { take, shot, projectId } = target;
  const { beats } = context(target);
  const requested = beats.flatMap((beat, i) => result?.marks[i] === "fail"
    ? [`第${i + 1}拍 ${beat.timeRange} ${beat.action}`] : []);
  const stop = workspace?.project.id === projectId && repeatedRepair(projectId, shot, workspace.takes);
  const order = result && repairOrder(result);
  const advice: string[] = repairAdvice(result?.note ?? "").filter(t => !order || t.kind === "口型" || t.kind === "接缝")
    .map(t => t.kind === "口型"
    ? "按句复核实际说话人，画外音和反应镜不得给画内人补口型。" : t.advice);
  if (order) advice.unshift(order);
  const instruction = stop ? "两次失败，先重新评估原因和替代方案，不要重复生成或提交修改。" :
    "先区分实见与意图，再给局部建议。未见原片不得声称看过。";
  const observed = [observationText(result?.observations), attemptText(result?.attempts)].filter(Boolean).join("\n");
  const fullQuestion = [
    instruction, ...advice,
    `请只为本镜视频 v${take.versionNumber} 的未达标项提出局部返修方案。逐拍区分动作、文字和声音，保留已达标内容、机位、原声和剪点。`,
    observed, "作者审片意见", result?.note, "需复核的节拍", ...requested,
  ].join("\n");
  const initialQuestion = !result ? "" : fullQuestion.length <= 4000 ? fullQuestion : [
    instruction, ...advice, "请仅返修以下未达标项，保留已达标内容、机位、原声、剪点及其他节拍。",
    observed, result.note, ...beats.flatMap((beat, i) => result.marks[i] === "fail" ? [`第${i + 1}拍 ${beat.timeRange}`] : []),
  ].join("\n");
  if (!open) return (
    <button type="button" className="btn-secondary text-[11px] ml-2" data-testid={result ? "candidate-review-repair" : "candidate-repair-history"}
      onClick={() => setOpen(true)}>{result ? stop ? "预览重新评估请求" : "预览本镜返修请求" : "查看本版返修记录与撤销"}</button>
  );
  if (!workspace || workspace.project.id !== projectId ||
      !workspace.takes.some(t => t.id === take.id && t.shotId === shot.id && !t.rejected && t.mediaSha256 === take.mediaSha256)) {
    return <p role="alert">返修版本已变化，请重新选择。</p>;
  }
  const panel = {
    workspace, episodeShots: [shot],
    candidateTakeId: take.id, initialQuestion,
  };
  return (
    <div data-testid="candidate-repair-draft">
      {result && <p>仅预填审片意见，确认后才会发送。候选视频未上传。</p>}
      {initialQuestion.length > 4000
        ? <p role="alert">请求超过 4000 字，请精简审片意见或分批核对动作。</p>
        : <DirectorAssistantPanel {...panel} />}
    </div>
  );
}

export function CandidateReview(props: Target & { seek: (time: number) => void; changed: () => void; peer?: Target["take"] | null; now?: () => number | undefined }) {
  const { projectId, shot, take } = props;
  const { stamp, beats } = context(props);
  const historical = storedVerdict(props);
  const key = reviewKey(props), session = studioSessionToken();
  const [receipt, setReceipt] = useState<{key:string; verdict:Verdict}>();
  const saved = receipt?.key === key ? receipt.verdict : read(props);
  const activeKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeKey.current = key;
    return () => { activeKey.current = null; };
  }, [key]);
  const cached = useDrafts(s => s.rows.get(key));
  const form:Draft = cached ?? {
    projectId, episodeId:shot.episodeId, shotId:shot.id, takeId:take.id, version:take.versionNumber,
    revision:projectReview(props)?.revision ?? 0, marks:saved?.marks ?? beats.map(() => ""),
    note:saved?.note ?? "", observations:saved?.observations ?? [], attempts:saved?.attempts ?? [],
    viewing:saved?.viewing, screening:saved?.screening ?? "",
  };
  const { marks, note, observations, attempts, viewing, screening, entry } = form;
  function edit(patch:Partial<Fields>) {
    if (activeKey.current !== key || session !== studioSessionToken()) return;
    useDrafts.setState(state => {
      const rows = new Map(state.rows);
      rows.set(key, {...(rows.get(key) ?? form), ...patch});
      return {rows};
    });
  }
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const win = resolveShotTrimWindow(shot);
  const dirty = !saved || !!entry?.detail.trim() || saved.note !== note || saved.screening !== screening || saved.marks.join() !== marks.join() ||
    JSON.stringify(saved.attempts ?? []) !== JSON.stringify(attempts) ||
    JSON.stringify(saved.viewing) !== JSON.stringify(viewing) ||
    JSON.stringify(saved.observations ?? []) !== JSON.stringify(observations);
  const failed = marks.includes("fail");
  const verified = take.mediaSha256 && /^[a-f0-9]{64}$/i.test(take.mediaSha256);
  const peer = viewing?.order.find(t => t.takeId !== take.id);
  const wrongPeer = peer && (props.peer?.id !== peer.takeId || props.peer.mediaSha256 !== peer.hash);
  const issue = (entry?.detail.trim() ? "还有实见内容未加入。请先加入本次审片，或清空这条输入。" : "") ||
    observationIssue(shot, observations, failed, take.durationSec) ||
    attemptIssue(shot, attempts, failed, take.durationSec, observations) ||
    (wrongPeer ? "另一槽位已换版，请在动作精选中重新选择实际观看顺序，或选择不记录。" : "");
  const ready = verified && !issue && !busy && !saving && marks.every(Boolean) && (!failed || note.trim());
  const button = "btn-secondary text-[11px] px-2 py-1 disabled:opacity-50";

  async function inspect() {
    setBusy(true);
    setError("");
    try {
      const res = await getDesktopClient().inspectShotVisuals({ projectId, shotId: shot.id, candidateTakeId: take.id });
      if (res.ok) edit({ screening:[res.noteText ?? res.message, ...(res.issues ?? [])].join(" ") });
      else setError(res.message);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  async function save() {
    if (!ready || !dirty || session !== studioSessionToken() || useDrafts.getState().rows.get(key) !== form) return;
    const reply = captureWorkspaceReply();
    setSaving(true);
    try {
      const parsed = SaveCandidateReviewSchema.safeParse({
        projectId, episodeId: shot.episodeId, shotId: shot.id, takeId: take.id,
        mediaSha256: take.mediaSha256, stamp, marks, note, screening,
        ...(observations.length ? { observations } : {}),
        ...(attempts.length ? { attempts } : {}), ...(viewing ? { viewing } : {}),
        expectedRevision: projectReview(props)?.revision ?? 0,
      });
      if (!parsed.success) throw new Error("审片资料不完整或过长，请检查意见和逐拍结论。");
      if (!(await flushPendingSaves())) throw new Error("请先保存镜头修改，再保存审片意见。");
      if (!reply.active() || useStudioStore.getState().workspace?.project.id !== projectId ||
          useDrafts.getState().rows.get(key) !== form) return;
      const reviews = await getDesktopClient().saveCandidateReview(parsed.data);
      const result = reviews.find(r => r.takeId === take.id)?.verdict;
      if (result?.stamp !== stamp) throw new Error("未收到此版的审片记录，请重新打开作品核对。");
      if (!reply.update(ws => mergeCandidateReviews(ws, parsed.data, reviews))) return;
      // A newly opened panel may already have newer text under the same key.
      forget(key, form);
      setReceipt({key,verdict:result});
      props.changed();
      setError("");
    } catch (e) { setError(cleanIpcError(e, "未能保存审片记录，请检查作品目录。")); }
    finally { setSaving(false); }
  }

  return (
    <section data-testid="candidate-review" className="rounded-lg border border-[var(--border-subtle)] p-3 space-y-2 text-xs">
      <div className="flex items-center gap-2">
        <strong>版本 {take.versionNumber} · 逐拍审片</strong>
        <button type="button" className={button} disabled={busy || saving} onClick={inspect} data-testid="candidate-local-qc">
          {busy ? "正在抽帧…" : "初筛此版本"}
        </button>
        <span className="text-[var(--text-muted)]">仅检查连戏和色彩，动作由作者确认</span>
      </div>
      <p>先看原片，记录时码、谁在画内、实际动作和听到的声音。不清楚的地方可写未知。</p>
      {cached && <p>本次输入暂存于当前作品会话。点「保存审片结论」后才会写入作品。</p>}
      <ObservedMoments rows={observations} entry={entry} onChange={(observations,entry) => edit({observations,entry})} seek={props.seek}
        start={win.trimInSec} end={Math.min(win.trimOutSec, take.durationSec ?? win.trimOutSec)} disabled={saving} />
      <ActionAttempts rows={attempts} change={attempts=>edit({attempts})} take={take} peer={props.peer} start={win.trimInSec}
        end={Math.min(win.trimOutSec, take.durationSec ?? win.trimOutSec)} failed={failed} disabled={saving}
        viewing={viewing} setViewing={viewing=>edit({viewing})} now={props.now} seek={props.seek}/>
      {issue && <p role="status">{issue}</p>}
      <textarea data-testid="candidate-review-note" aria-label="审片意见" className="input-field w-full"
        placeholder="先记实见和实听，对照后补充偏差。需返修时必填。" value={note} maxLength={1200}
        disabled={saving} onChange={e => edit({note:e.target.value})} />
      <details open={Boolean(saved || historical || screening)}>
      <summary className="cursor-pointer">对照分镜与逐拍要求</summary>
      {screening && <p data-testid="candidate-screening">{screening}</p>}
      {(failed || screening.includes("项待复核")) && <RepairTriage projectId={projectId} shot={shot}
        priority={failed ? repairOrder({note,attempts,observations}) : undefined}
        issues={failed && note.trim() ? [note] : [screening]}
        ranges={beats.flatMap((b, i) => marks[i] === "fail" ? [`第${i + 1}拍 ${b.timeRange}`] : [])} />}
      {beats.map((beat, i) => {
        const start = Number(beat.timeRange.match(/^\s*(\d+(?:\.\d+)?)/)?.[1] ?? 0);
        return (
          <div key={i} className="flex items-center gap-2">
            <button type="button" className={button + " shrink-0"} data-testid={`seek-beat-${i}`}
              onClick={() => props.seek(Math.min(win.trimOutSec, win.trimInSec + start * (shot.playbackRate ?? 1)))}>
              {beat.timeRange || "定位开头"}
            </button>
            <span className="flex-1 whitespace-pre-wrap">{beat.action}</span>
            {(["pass", "fail"] as const).map(value => (
              <button key={value} type="button" disabled={saving} data-testid={`${value}-beat-${i}`} aria-pressed={marks[i] === value}
                className={button + " shrink-0 aria-pressed:bg-[var(--accent-primary)] aria-pressed:text-white"}
                onClick={() => {
                  const next = marks.map((v,n) => n === i ? value : v);
                  if (next[i] !== marks[i]) edit({marks:next, attempts:attempts.map(a => ({ ...a, localUse: undefined }))});
                }}>
                {value === "pass" ? "达标" : "需返修"}
              </button>
            ))}
          </div>
        );
      })}
      <button type="button" className={button} data-testid="save-candidate-review" disabled={!ready || !dirty} onClick={save}>保存审片结论</button>
      <span role="status" className="ml-2">{!verified ? "缺少视频摘要，请重新导入原片后审片。"
        : saving ? "正在核验原片并保存…" : dirty ? "逐拍确认后保存到作品"
          : failed ? "已记录需返修，复审通过前暂停采用此版" : "已记录达标，可确认采用"}</span>
      {!attempts.length && !observations.length && <p>仅有逐拍结论。尚无独立时码记录，无法自动判断接触过程、身份或声音。</p>}
      {saved && failed && !dirty && <RepairDraft key={saved.checkedAt} target={props} result={saved} />}
      {!saved && (historical || failedReview(props)) && (
        <div role="status">
          此前结论与当前作品或画面要求不一致，请重新审片。{failedReview(props) && "复审前暂停采用此版。"}
          {historical && <p className="whitespace-pre-wrap">上次逐拍意见 · {historical.marks.map((mark, i) =>
            `第${i + 1}拍${mark === "fail" ? "需返修" : "达标"}`).join("，")}。{historical.note}</p>}
          {historical?.attempts?.length ? <p className="whitespace-pre-wrap">{attemptText(historical.attempts)}</p> : null}
          <RepairDraft target={props} />
        </div>
      )}
      </details>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function reviewKey(target: Target) {
  return JSON.stringify([studioSessionToken(),target.take.versionNumber,target.take.durationSec,
    target.take.inkProtection === undefined ? "none" : target.take.inkProtection,
    context(target).stamp,projectReview(target)?.revision ?? 0]);
}
