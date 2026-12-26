import { useState } from "react";
import { retakeExclusion } from "@shared/retake-ranking";
import type { RetakeRank, RetakeSource, RetakeWindow } from "@shared/retake-window";
import type { Shot, Take } from "@shared/types/domain";

export type SavedWindow = {
  window: RetakeWindow;
  rank: RetakeRank;
  basis: string;
  purpose: string;
};

export function retakeBasis(t: Take) {
  return JSON.stringify([t.id, t.mediaSha256?.toLowerCase(), t.candidateReview?.revision]);
}

export function RetakeSources({ projectId, takes, shot, base, pick, saved, purpose, setPurpose }: {
  projectId: string; takes: Take[]; shot: Shot; base: Take;
  pick: (source: RetakeSource, prior?: RetakeWindow) => void;
  saved: SavedWindow[]; purpose: string; setPurpose: (value: string) => void;
}) {
  const [search, query] = useState("");
  const lines = shot.dialogueTurns?.length ? shot.dialogueTurns :
    (shot.dialogue ? [{id:"single", speaker:shot.speaker, text:shot.dialogue}] : []);
  const sources = takes.filter(t => t.shotId === shot.id && t.kind === "video" && t.id !== base.id);
  const items = sources.map(t => {
    const issue = retakeExclusion(projectId, shot, t, base);
    const pick = saved.find(x => x.purpose === purpose && x.basis === retakeBasis(t));
    const verdict = t.candidateReview?.verdict;
    const note = [verdict?.note, ...verdict?.observations?.map(o =>
      o.at.toFixed(3) + " 秒 · " + o.dimension + " · " + o.finding +
      (o.dimension === "声音" ? " · " + o.voice : "") + " · " + o.detail) ?? []].filter(Boolean).join("；");
    return { t, issue, pick: issue ? undefined : pick, note };
  }).sort((a,b) => Number(!!a.issue) - Number(!!b.issue) ||
    (a.pick?.rank.difference ?? Infinity) - (b.pick?.rank.difference ?? Infinity) ||
    b.t.versionNumber - a.t.versionNumber);
  const word = search.trim().toLowerCase();
  const shown = items.filter(({note}) => note.toLowerCase().includes(word));
  const ranked = shown.filter(i => i.pick);
  return <details className="space-y-1">
    <summary className="cursor-pointer">先从本镜选段 · {items.filter(i => !i.issue).length} 版可核对</summary>
    <p>逐拍合格才参与。选用时确认有权在本机剪辑。按任务分别标出必保动作和声点，软件会在本次编辑中比较已标版本的接缝。切换任务不会沿用另一组标记。</p>
    <div className="flex flex-wrap gap-1">
      {["无对白动作", "逐句对白", "反应"].map(value =>
        <button type="button" key={value} aria-pressed={purpose.startsWith(value)}
          className={purpose.startsWith(value) ? "btn-primary" : "btn-secondary"}
          onClick={() => { query(""); setPurpose(value); }}>{value}</button>)}
    </div>
    {purpose.startsWith("逐句对白") && lines.map((line, index) => {
      const label = "逐句对白 · 第" + (index + 1) + "句 " + line.speaker;
      return <button type="button" className="btn-secondary max-w-full truncate" key={line.id}
        aria-pressed={purpose === label} onClick={() => { setPurpose(label); query(line.text); }}>
        {index + 1} · {line.speaker} {line.text}</button>;
    })}
    {purpose.startsWith("逐句对白") && <p>仅检索审片意见和实见记录，复说与说话人请按句逐一复核，没有声音识别结果。</p>}
    <label className="block">按审片意见或实见记录查找
      <input className="aivora-input w-full" placeholder={purpose.startsWith("逐句对白") ? "输入说话人或对应原句" : "例如夹住、回头"}
        value={search} onChange={e => query(e.target.value)} />
    </label>
    {!sources.length ? <p>没有其他本镜素材。可选本地补片。</p> :
      !shown.length ? <p>没有匹配的审片记录，不能确认片内是否有这段{purpose}。请清空搜索再逐版核实。</p> :
      !shown.some(x => !x.issue) && <p>没有符合条件的候选。先核对来源与逐拍结论。</p>}
    {ranked.length > 1 && <p>当前任务已有 {ranked.length} 个版本可比，V{ranked[0]!.t.versionNumber} 的邻帧差异最小。打开后重核，未采用。</p>}
    <ul className="max-h-56 overflow-y-auto space-y-1">
      {shown.map(({ t, issue, pick: previous, note }) => <li key={t.id} className="border-b py-1">
        <p>V{t.versionNumber} · {issue ?? (previous
          ? "起帧 " + previous.rank.first + "，邻帧差异 " + previous.rank.difference.toFixed(1)
          : "可选，尚未按本任务选窗")}</p>
        {note && <p className="break-all">{note}</p>}
        {!issue && <button type="button" className="btn-secondary"
          onClick={() => pick({takeId:t.id, sha:t.mediaSha256!.toLowerCase(), revision:t.candidateReview!.revision,
            confirmedLocalUse:true}, previous?.window)}>确认本机使用 V{t.versionNumber} · {previous ? "重核选窗" : "标记"}</button>}
      </li>)}
    </ul>
    <p>排序按保留邻帧的缩略画面色差，不证明说话人、动作或方向。没有可信反应镜或夹持动作时，请复查素材。必读时长超过允许范围时，换补片也不能解决，请先重定目标。</p>
  </details>;
}
