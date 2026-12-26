import { useState } from "react";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { isEpisodeFrozen } from "@shared/rework-impact";
import { studioSessionToken, useStudioStore } from "../../store/useStudioStore";
import { useFinalizedPreviewTimeline } from "../editor/useFinalizedPreviewTimeline";
import { inspiration, lens, revisionStamp, techniques, type Book, type Purpose } from "./techniques";

function Compare({ws, shot, purpose}: {ws: ProjectWorkspace; shot: Shot; purpose: Purpose}) {
  const {timeline, synced, error, retry} = useFinalizedPreviewTimeline(ws, shot.episodeId);
  if (!synced || !timeline) return <p>{error || "正在读取已保存时间轴…"}{error && <button type="button" onClick={retry}>重读</button>}</p>;
  const i = timeline.windows.findIndex(w => w.shotId === shot.id);
  const w = timeline.windows[i];
  if (!w || w.visualIssue) return <p>本镜缺少可用画面，请核对选版。</p>;
  const cues = timeline.cues.filter(c => c.endSec > w.startSec && c.startSec < w.endSec);
  const start = w.startSec;
  const end = w.endSec;
  const length = end - start;
  const pivot = cues.find(c => c.endSec > start + length * 0.25 && c.endSec < end - length * 0.2)?.endSec;
  const time = (x: number) => x.toFixed(2) + " 秒";
  const order = purpose === "prop" ? ["确认来源", "接触后跟手移动", "停留看清出态"] :
    purpose === "sound" ? ["先看人物", "依声音反应", "交代声源"] :
    purpose === "glance" ? ["交代位置", "转移视线", "交代视线落点"] :
    purpose === "animation" ? ["起势", "受力", "结果姿态"] : ["触发事件", "确认变化", "人物反应"];
  return <div className="space-y-1">
    <p>本集 {time(start)} 至 {time(end)} · 画面 {w.visualTakeId || "待核"} · 配音 {w.speechTakeId || "无独立配音"}。
      锁住当前时间轴与声音，只比较镜内节拍，未重排素材、合成或试听。</p>
    {["A · 先交代", "B · 先留悬念"].map((label, j) => {
      const cut = j ? start + length * 0.6 : pivot ?? start + length * 0.43;
      const a = j ? [order[0] + "的局部", "补足线索再" + order[1], order[2]] : order;
      return <div key={label} className="rounded border p-2">
        <strong>{label}</strong>
        <p>{time(start)} {a[0]} → {time(cut)} {a[1]} → {time(cut + (end - cut) * 0.56)} {a[2]}</p>
        <p>{j ? "揭示较迟，需复核停留够不够。" : pivot ? "中段对齐已有字幕出点，仍需试听。" : "留出较长反应时间，需复核是否提前泄露。"}</p>
      </div>;
    })}
    <p>相邻镜保持原样。请核对前镜交给本镜的状态，及后镜反应是否有依据。</p>
  </div>;
}

type Change = { before: string; after: string; stamp: string; session: number; applied: boolean; cardId: string };
export function TechniqueTransfer({ ws, shot, purpose, book, current }: {
  ws: ProjectWorkspace; shot: Shot; purpose: Purpose; book: Book; current: () => boolean;
}) {
  const [compare, setCompare] = useState(false);
  const [change, setChange] = useState<Change>();
  const [error, setError] = useState("");
  const [adjust, setAdjust] = useState("");
  const [verified, setVerified] = useState(false);
  const {example, warning} = inspiration(book, purpose);
  const frame = lens(ws, shot);
  const protectedShot = Boolean(shot.locked || ws.readOnlyReason || ws.archiveRescue || isEpisodeFrozen(ws, shot.episodeId));
  const gate = (item: Change) => {
    const live = useStudioStore.getState();
    const w = live.workspace, s = w?.shots.find(t => t.id === shot.id && t.episodeId === shot.episodeId);
    if (!w || !s || w.readOnlyReason || w.archiveRescue || s.locked || isEpisodeFrozen(w, s.episodeId) ||
        item.session !== studioSessionToken() || live.activeShotId !== s.id || live.activeEpisodeId !== s.episodeId ||
        s.visualPrompt !== (item.applied ? item.after : item.before) ||
        revisionStamp(w, { ...s, visualPrompt: item.before }) !== item.stamp ||
        (!item.applied && (!current() || example?.id !== item.cardId))) {
      setError("版本、机位、技法或作品已变更，未改动。请回到分镜核对。");
      return;
    }
    live.editShot({shotId: shot.id, visualPrompt: item.applied ? item.before : item.after});
    setChange(item.applied ? undefined : { ...item, applied: true });
    setError("");
  };
  return <section className="space-y-2" data-testid="director-transfer">
    <strong>{shot.title} · {techniques[purpose].label}</strong>
    <p>{frame.identity}。素材 {frame.win.trimInSec}–{frame.win.trimOutSec} 秒，按 {frame.win.playbackRate} 倍播放。{frame.camera}</p>
    <button type="button" className="btn-secondary" onClick={() => setCompare(!compare)}>{compare ? "收起对照" : "只读对照两种节拍"}</button>
    {compare && <Compare ws={ws} shot={shot} purpose={purpose} />}
    {warning && <p>本剧反例提醒 · {warning.observation}。{warning.counterexample}</p>}
    {protectedShot && <p>本镜受保护，只可查看。</p>}
    {!example && <p>没有已启用的正例。可以先记一条技法，反例只作提醒。</p>}
    {example && !protectedShot && !change && <>
      <p>本剧启用 · {example.technique}</p>
      <p>适用 · {example.condition}　避用 · {example.counterexample}</p>
      <label>将方法改写成本镜动作、机位或切点。仅填写原创指令
        <textarea className="aivora-input w-full" maxLength={360} value={adjust} onChange={e => {
          setAdjust(e.target.value); setVerified(false);
        }} /></label>
      <label><input type="checkbox" checked={verified} onChange={e => setVerified(e.target.checked)}/>
        已核对原意、出入态、遮挡、定时和反例，未引用原片内容</label>
      <button type="button" className="btn-secondary" disabled={!verified || !adjust.trim()} onClick={() => {
        const text = frame.identity + "。" + adjust.trim();
        if (shot.visualPrompt.includes(text)) { setError("现稿已包含该动作。"); return; }
        setChange({before: shot.visualPrompt, after: [shot.visualPrompt, text].filter(Boolean).join("\n"),
          cardId: example.id, stamp: revisionStamp(ws, shot), session: studioSessionToken(), applied: false});
        setError("");
      }}>预览本镜改动</button>
    </>}
    {change && <div className="space-y-1 break-words">
      <p>原稿 · {change.before || "空"}</p><p>提案 · {change.after}</p>
      <p>只改本镜画面描述。表演单、声音、机位数据和其他镜头不动，后续生成仍须复核。</p>
      <button type="button" className="btn-primary" disabled={protectedShot} onClick={() => gate(change)}>
        {change.applied ? "撤销本次应用" : "确认写入本镜草稿"}</button>
      <button type="button" className="btn-secondary" onClick={() => {setChange(undefined); setError("");}}>
        {change.applied ? "结束本次撤销" : "取消"}</button>
      {change.applied && <p>已交给分镜保存，请看保存状态。离开面板后本次撤销结束。</p>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
