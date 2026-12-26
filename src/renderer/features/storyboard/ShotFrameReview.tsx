import { useMemo, useRef, useState } from "react";
import { resolveActiveVisualTake } from "@shared/media-selection";
import { computeEpisodeExportSnapshotDigest } from "@shared/studio-truth";
import { computeVisualReviewInputDigest } from "@shared/visual-review-digest";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import type { ShotFrameRequest, ShotFrameResult } from "@shared/types/shot-review-frames";
import { getDesktopClient } from "../../lib/desktop-client";
import { captureWorkspaceReply, studioSessionToken } from "../../store/studio-session";
import { useStudioStore } from "../../store/useStudioStore";

const labels = { source: "已采用裁后源片", formal: "正式导出", preview: "预览导出" };
type Props = { workspace: ProjectWorkspace; shot: Shot; onSelect?: (start: number, end: number) => void };

export function ShotFrameReview({ workspace, shot, onSelect }: Props) {
  const models = useStudioStore(s => s.modelCenter);
  const review = useMemo(() => computeVisualReviewInputDigest(workspace, shot.id, models),
    [workspace, shot.id, models]);
  const snapshot = useMemo(() => computeEpisodeExportSnapshotDigest(workspace, shot.episodeId),
    [workspace, shot.episodeId]);
  return <FramePanel key={JSON.stringify([studioSessionToken(), workspace.project.id, shot.id, snapshot, review])}
    workspace={workspace} shot={shot} snapshot={snapshot} onSelect={onSelect} />;
}

function FramePanel({ workspace, shot, snapshot, onSelect }: Props & { snapshot: string }) {
  const projectId = workspace.project.id;
  const saveState = useStudioStore(s => s.saveState);
  const [result, setResult] = useState<ShotFrameResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [index, setIndex] = useState(0);
  const [first, setFirst] = useState<number | null>(null);
  const [selection, setSelection] = useState("");
  const [choice, setChoice] = useState("0");
  const reading = useRef(false);
  const take = resolveActiveVisualTake(shot, workspace.takes);
  const targets: { label: string; target: ShotFrameRequest["target"] }[] = [];
  if (take?.kind === "video") targets.push({
    target: { mode: "source", takeId: take.id }, label: labels.source + " V" + take.versionNumber,
  });
  for (const mode of ["preview", "formal"] as const) {
    targets.push({ label: "最近一次" + labels[mode], target: { mode } });
    for (const rec of workspace.deliveryRecords ?? []) {
      if (rec.episodeId !== shot.episodeId || rec.snapshotDigest !== snapshot ||
        rec.status !== "published" || rec.exportMode !== mode) continue;
      targets.push({ label: labels[mode] + " · " + new Date(rec.createdAt).toLocaleString() + " · " +
        rec.outputSha256.slice(0, 8), target: { mode, recordId: rec.id } });
    }
  }

  async function inspect() {
    const target = targets[Number(choice)]?.target;
    if (reading.current || !target || saveState === "saving" || saveState === "error") return;
    reading.current = true;
    const reply = captureWorkspaceReply();
    setBusy(true);
    setFirst(null);
    setSelection("");
    setResult(null);
    try {
      const data = await getDesktopClient().readShotReviewFrames({ projectId, shotId: shot.id, snapshot, target });
      if (!reply.active()) return;
      if (data.ok && (data.snapshot !== snapshot || data.mode !== target.mode ||
          (target.mode === "source" ? target.takeId !== data.targetId :
            !!target.recordId && target.recordId !== data.targetId))) {
        setResult({ ok: false, message: "复核版本已变化，请重新选择。" });
        return;
      }
      setIndex(data.ok ? Math.max(0, (data.hints[0]?.start ?? 0) - 1) : 0);
      setResult(data);
    } catch {
      if (reply.active()) setResult({ ok: false, message: "无法读取逐帧画面，请在桌面端重新选择。" });
    } finally {
      reading.current = false;
      if (reply.active()) setBusy(false);
    }
  }

  const elapsed = result?.ok ? result.times[index] ?? 0 : 0;
  return <details className="space-y-2 border-t pt-2" onToggle={e => {
    if (!e.currentTarget.open) setResult(null);
  }}>
    <summary className="cursor-pointer font-semibold">本地逐帧复核 · 短遮挡与闪变</summary>
    <p>按本集当前剪辑核对。源片不含导出效果，预览可能使用候选。正式版单独读取，不替代签核。</p>
    <select aria-label="逐帧复核对象" className="input-field w-full" value={choice} disabled={busy}
      onChange={e => { setChoice(e.target.value); setResult(null); }}>
      {targets.map(({ label }, i) => <option key={i} value={i}>{label}</option>)}
    </select>
    <button type="button" className="btn-secondary" data-testid="read-shot-frames" onClick={() => void inspect()}
      disabled={busy || saveState === "saving" || saveState === "error"}>
      {busy ? "正在核对文件和帧时码…" : "读取本镜每一帧和文件音轨"}
    </button>
    {result && !result.ok && <p role="alert">{result.message}</p>}
    {result?.ok && <section className="space-y-2">
      <p>{labels[result.mode]} · 文件摘要 {result.sha256.slice(0, 12)} · 本集计划区间 {result.recordStartSec.toFixed(3)}–
        {result.recordEndSec.toFixed(3)} 秒</p>
      {result.warning && <p role="alert" className="text-amber-400">{result.warning}</p>}
      <p>{result.hints.length ? "疑似短遮挡或闪变，点击查看前一帧" : "未提示短突变。渐变或小遮挡仍可能漏检。"}
        画面为缩略图，接触和读字仍需原尺寸复核。</p>
      <div className="flex flex-wrap gap-1 max-h-24 overflow-auto">
        {result.hints.map(h => <button type="button" key={h.start} className="btn-secondary"
          onClick={() => setIndex(Math.max(0, h.start - 1))}>第 {h.start + 1}–{h.end + 1} 帧</button>)}
      </div>
      <img className="mx-auto max-h-72 max-w-full" src={result.images[index]} alt={"区间第 " + (index + 1) + " 帧"} />
      <p>区间第 {index + 1}/{result.times.length} 帧 · 从零计 {index} · 文件 {(result.fileStartSec + elapsed).toFixed(3)} 秒</p>
      {result.mode === "source" && <p>按 {result.playbackRate} 倍速估算，集内约 {(result.recordStartSec +
        elapsed / result.playbackRate).toFixed(3)} 秒。定格、补时和叠化请看导出版本。</p>}
      <input type="range" aria-label="区间逐帧" min={0} max={result.times.length - 1} step={1}
        value={index} className="w-full" onChange={e => setIndex(Number(e.target.value))} />
      <div className="flex gap-1">
        <button type="button" className="btn-secondary" disabled={index <= 0} onClick={() => setIndex(index - 1)}>上一帧</button>
        <button type="button" className="btn-secondary" disabled={index >= result.times.length - 1}
          onClick={() => setIndex(index + 1)}>下一帧</button>
      </div>
      {result.mode === "source" && onSelect && <div className="space-y-1">
        <p>裁后范围内逐帧选择，首末帧均计入。区间外不扩帧，接触和遮挡仍需人工判断。</p>
        <button type="button" className="btn-secondary" onClick={() => {
          setFirst(index); setSelection("");
        }}>设补拍首帧{first !== null ? "（第 " + (first + 1) + " 帧）" : ""}</button>
        <button type="button" className="btn-secondary" disabled={first === null || index < first}
          onClick={() => {
            if (first === null || first > index) return;
            const start = Number((result.fileStartSec + result.times[first]!).toFixed(6));
            const next = result.times[index + 1];
            const end = next === undefined ? result.fileEndSec : Number((result.fileStartSec + next).toFixed(6));
            onSelect(start, end);
            setSelection("已带入下方局部补拍，第 " + (first + 1) + "–" + (index + 1) + " 帧，共 " +
              (index - first + 1) + " 帧。原片 " + start + "–" + end + " 秒。");
          }}>以本帧结束并带入</button>
        <p role="status">{selection}</p>
      </div>}
      {result.audio ? <>
        <p>{result.mode === "source" ? "源文件原速音轨" : "导出文件混音"} · 本镜区间单声道试听，未评音质</p>
        <audio className="w-full" controls preload="none" src={result.audio} />
      </> : <p>未取得本区间音轨，不能确认声音。</p>}
    </section>}
  </details>;
}
