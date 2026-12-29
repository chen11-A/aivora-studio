import { previewTimelineSnapshotKey } from "@shared/preview-timeline";
import { useLayoutEffect, useRef, useState } from "react";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { isEpisodeFrozen } from "@shared/rework-impact";
import { isPerformanceSheetDraftDirty } from "../storyboard/performance-sheet-draft-state";
import { flushPendingSaves, studioSessionToken, useStudioStore } from "../../store/useStudioStore";
import { applyTechnique } from "@shared/director-technique";
import type { ShotPerformanceSheet } from "@shared/types/performance-sheet";
import { AlternateRehearsal } from "./AlternateRehearsal";
import { localMatches } from "./experience";
import { lens, revisionStamp, techniques, type Book, type Card, type Purpose } from "./techniques";

type Change = { approval: string; before: Shot["performanceSheet"]; after: ShotPerformanceSheet;
  stamp: string; session: number; applied: boolean; cardId: string };
export function TechniqueTransfer({ ws, shot, purpose, book, current, confirmSource }: {
  ws: ProjectWorkspace; shot: Shot; purpose: Purpose; book: Book; current: () => boolean;
  confirmSource: (card: Card, instruction?: string) => Promise<boolean>;
}) {
  const [compare, setCompare] = useState(false);
  const [change, setChange] = useState<Change>();
  const [error, setError] = useState("");
  const [adjust, setAdjust] = useState("");
  const [verified, setVerified] = useState(false);
  const {example, warning, reasons, notes, skipped} = localMatches(book, purpose, shot);
  const frame = lens(ws, shot);
  const approval = JSON.stringify([example, warning, book.changes[0], revisionStamp(ws, shot),
    previewTimelineSnapshotKey(ws, shot.episodeId)]);
  useLayoutEffect(() => {
    setVerified(false);
    setAdjust("");
    setChange(old => old?.applied ? old : undefined);
    setError("");
  }, [approval]);
  const protectedShot = Boolean(shot.locked || ws.readOnlyReason || ws.archiveRescue || isEpisodeFrozen(ws, shot.episodeId));
  const active = useRef<Change | undefined>(undefined);
  useLayoutEffect(() => {
    active.current = change;
    return () => { active.current = undefined; };
  }, [change]);
  const busy = () => {
    const state = useStudioStore.getState();
    if (isPerformanceSheetDraftDirty(shot.id) || state.saveState === "saving" || state.saveState === "error") {
      setError("请先在分镜处理表演单草稿或保存失败的修改，再回到这里核对。");
      return true;
    }
    return false;
  };
  const gate = async (item: Change) => {
    if (busy()) return;
    if (!await flushPendingSaves()) { setError("保存队列未完成，未修改表演单。"); return; }
    if (active.current !== item || busy()) return;
    if (!item.applied) {
      let eligible = false;
      try {
        eligible = !!example && await confirmSource(example, item.after.technique?.instruction);
      } catch (reason) {
        if (active.current === item) setError(reason instanceof Error && reason.message.includes("复制参考片笔记")
          ? reason.message : "无法读取技法来源，请刷新本机笔记后重试。");
        return;
      }
      if (active.current !== item) return;
      if (!eligible) { setError("作品或技法来源发生变化，请重新打开确认。"); return; }
    }
    if (busy()) return;
    const live = useStudioStore.getState();
    const w = live.workspace, s = w?.shots.find(t => t.id === shot.id && t.episodeId === shot.episodeId);
    if (!w || !s || w.readOnlyReason || w.archiveRescue || s.locked || isEpisodeFrozen(w, s.episodeId) ||
        item.session !== studioSessionToken() || live.activeShotId !== s.id || live.activeEpisodeId !== s.episodeId ||
        JSON.stringify(s.performanceSheet ?? null) !== JSON.stringify((item.applied ? item.after : item.before) ?? null) ||
        revisionStamp(w, { ...s, performanceSheet: item.before }) !== item.stamp ||
        (!item.applied && (!current() || localMatches(book, purpose, s).example?.id !== item.cardId || item.approval !== approval ||
          previewTimelineSnapshotKey(w, s.episodeId) !== previewTimelineSnapshotKey(ws, s.episodeId)))) {
      setError("版本、机位、技法或作品已变更，未改动。请回到分镜核对。");
      return;
    }
    live.editShot({shotId: shot.id, performanceSheet: item.applied ? item.before ?? null : item.after});
    setChange(item.applied ? undefined : { ...item, applied: true });
    setError("");
  };
  return <section className="space-y-2" data-testid="director-transfer">
    <strong>{shot.title} · {techniques[purpose].label}</strong>
    <p>{frame.identity}。素材 {frame.win.trimInSec}–{frame.win.trimOutSec} 秒，按 {frame.win.playbackRate} 倍播放。{frame.camera}</p>
    <button type="button" className="btn-secondary" onClick={() => setCompare(!compare)}>{compare ? "收起对照" : "试排两种揭示顺序"}</button>
    {compare && <AlternateRehearsal key={previewTimelineSnapshotKey(ws, shot.episodeId)} ws={ws} shot={shot} purpose={purpose} />}
    {notes.map(({card}) => <p key={card.id}>{card.lesson?.kind} · {card.role} · {card.observation}（本地笔记，仅供核对）</p>)}
    {warning && <p>本剧反例提醒 · {warning.observation}。{warning.counterexample}</p>}
    {skipped.slice(0, 3).map(reason => <p key={reason}>跳过不适用的技法 · {reason}</p>)}
    {protectedShot && <p>本镜受保护，只可查看。</p>}
    {!example && <p>当前镜头没有可用的正例。可以先记一条技法，反例只作提醒。</p>}
    {example && !protectedShot && !change && <>
      <p>参考正例 · {example.technique}（{reasons?.join('、')}）</p>
      <p>适用 · {example.condition}{"\u3000"}避用 · {example.counterexample}</p>
      <label>将方法改写成本镜动作、机位或切点。仅填写原创指令
        <textarea className="aivora-input w-full" maxLength={360} value={adjust} onChange={e => {
          setAdjust(e.target.value); setVerified(false);
        }} /></label>
      <label><input type="checkbox" checked={verified} onChange={e => setVerified(e.target.checked)}/>
        已核对原意、出入态、遮挡、定时和反例，未引用原片内容</label>
      <button type="button" className="btn-secondary" disabled={!verified || !adjust.trim()} onClick={() => {
        try {
          if (busy()) return;
          const after = applyTechnique(ws, shot, example, adjust, crypto.randomUUID());
          setChange({approval, before: shot.performanceSheet, after, cardId: example.id,
            stamp: revisionStamp(ws, shot), session: studioSessionToken(), applied: false});
          setError("");
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : "本次提案不可用，请复核。");
        }
      }}>预览本镜改动</button>
    </>}
    {change && <div className="space-y-1 break-words">
      <p>原技法 · {change.before?.technique?.instruction || "未设置"}</p>
      <p>新指令 · {change.after.technique?.instruction}</p>
      <p>本次技法事件 · {change.after.technique?.eventId}</p>
      <p>空间检查 · {change.after.technique?.spatialCheck}</p>
      <ol>{change.after.beats.map((b,i) => <li key={i}>第 {b.order} 拍 · {b.timeRange} · {b.action}</li>)}</ol>
      <p>{change.before ? "按上方逐拍预览替换技法。原技法自动建立的单拍会同步更新" : "建立本镜表演单"}。后续生成会使用原创指令，仍须确认实际输入。不会替换声音、机位或邻镜。</p>
      <button type="button" className="btn-primary" disabled={protectedShot} onClick={() => void gate(change)}>
        {change.applied ? "撤销本次应用" : "确认写入本镜表演单"}</button>
      <button type="button" className="btn-secondary" onClick={() => {setChange(undefined); setError("");}}>
        {change.applied ? "结束本次撤销" : "取消"}</button>
      {change.applied && <p>已交给分镜保存，请看保存状态。离开面板后本次撤销结束。</p>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
