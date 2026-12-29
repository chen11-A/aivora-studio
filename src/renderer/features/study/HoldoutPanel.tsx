import { useState } from "react";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { mismatch } from "@shared/technique-fit";
import { lineageIssue, Notebook, reusable, type Book, type Card, type Holdout } from "./techniques";

const options = ["原方案", "新方法", "均不适用", "证据不足"] as const;

export function holdoutIssue(book: Book, card: Card, shot: Shot, ws: ProjectWorkspace) {
  const blocked = lineageIssue(book, card);
  if (blocked) return blocked;
  if (!reusable(card)) return "只能对照未失效的正例。";
  const lesson = card.lesson;
  if (lesson?.scope === "本镜" || lesson?.scope === "分集" && lesson.episode !== shot.episodeId)
    return "此镜在技法适用范围之外。";
  const sourceScene = lesson?.scene ?? ws.shots.find(s => s.id === lesson?.shot && s.episodeId === lesson?.episode)?.sceneId;
  if (!sourceScene || !shot.sceneId || !shot.updatedAt) return "无法确认原场次或本镜版本，不能标记为留出场景。";
  if (shot.id === lesson?.shot || shot.sceneId === sourceScene && shot.episodeId === lesson?.episode)
    return "请在没有参与提炼的另一场次选镜，再对照这条技法。";
  if (shot.performanceSheet?.technique?.cardId === card.id) return "本镜已写入这版方法，不可用作原方案。";
}

export function recordHoldout(book: Book, row: Holdout) {
  const prior = book.holdouts ?? [];
  const entry = { id: row.cardId, event: "留出对照 · " + row.result, at: row.at };
  return Notebook.parse({ ...book, holdouts: [row, ...prior].slice(0, 250),
    changes: [entry, ...book.changes].slice(0, 1000) });
}

type Props = { book: Book; card: Card; shot: Shot; ws: ProjectWorkspace; record: (row: Holdout) => void };
export function HoldoutPanel({book, card, shot, ws, record}: Props) {
  const [reason, setReason] = useState("");
  const [result, setResult] = useState<Holdout["result"]>("证据不足");
  const [verified, setVerified] = useState(false);
  const issue = holdoutIssue(book, card, shot, ws);
  const conflict = mismatch(card, shot);
  const prior = book.holdouts?.filter(h => h.cardId === card.id) ?? [];
  const current = shot.performanceSheet?.technique;
  const base = current?.instruction || shot.performanceSheet?.beats.map(b => b.action).join(" → ") || shot.visualPrompt;
  return <details className="border-t space-y-1 pt-1" data-testid="director-holdout">
    <summary>换一场比较原方案与这版方法 · {prior.length} 条</summary>
    {prior.slice(0, 5).map((h, i) => <p key={i}>{h.at.slice(0,10)} · {h.shotId} · {h.result} · {h.reason}
      {ws.shots.find(s => s.id === h.shotId && s.episodeId === h.episodeId)?.updatedAt !== h.shotVersion && "（旧镜头版本）"}</p>)}
    {issue || !base ? <p>{issue || "本镜缺少可对照的原方案。"}</p> : <>
      <p>仅核对本地文字，不能据此认定回片成功。每次只对本镜当前版本生效，不自动启用、推广或改镜。</p>
      <p>原方案 · {shot.title} · {base}</p>
      <p>新方法 · {card.technique}{"\u3000"}适用 · {card.condition}{"\u3000"}反例 · {card.counterexample}</p>
      {conflict && <p>需避免的反例 · {conflict}</p>}
      <label>本镜判断<select className="input-field w-full" value={result}
        onChange={e => { setResult(e.target.value as Holdout["result"]); setVerified(false); }}>
        {options.map(o => <option key={o} disabled={!!conflict && o === "新方法"}>{o}</option>)}
      </select></label>
      <label>哪项要求被保住或破坏
        <input className="input-field w-full" value={reason} maxLength={360}
          onChange={e => { setReason(e.target.value); setVerified(false); }}/></label>
      <label><input type="checkbox" checked={verified} onChange={e => setVerified(e.target.checked)}/>
        本场未参与原方法提炼，已核对本镜及反例</label>
      <button className="btn-secondary" type="button" disabled={!verified || !reason.trim() || !!conflict && result === "新方法"}
        onClick={() => {
          setVerified(false);
          record({cardId: card.id, shotId: shot.id, sceneId: shot.sceneId, episodeId: shot.episodeId,
            baseCardId: current?.cardId, at: new Date().toISOString(), shotVersion: shot.updatedAt, result, reason});
        }}>记录本镜比较</button>
      <p>只有选“新方法”才保留该版在本镜的推荐资格。其他判断暂停本镜推荐，可重新比较。</p>
    </>}
  </details>;
}
