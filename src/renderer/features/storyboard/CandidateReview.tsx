import { useState } from "react";
import { z } from "zod";
import type { Shot, Take } from "@shared/types/domain";
import { resolveShotTrimWindow } from "@shared/media-selection";
import { getDesktopClient } from "../../lib/desktop-client";

const verdict = z.object({
  stamp: z.string(), marks: z.array(z.enum(["pass", "fail"])), note: z.string(),
  checkedAt: z.string(), screening: z.string(),
});
type Verdict = z.infer<typeof verdict>;
type Target = { projectId: string; shot: Shot; take: Take };

function context({ projectId, shot, take }: Target) {
  const beats = shot.performanceSheet?.beats.length ? shot.performanceSheet.beats
    : [{ timeRange: "", action: shot.visualPrompt || "核对本镜动作和衔接" }];
  const key = "aivora.candidate.v1:" + JSON.stringify([projectId, shot.episodeId, shot.id, take.id]);
  const stamp = JSON.stringify([take.mediaSha256, take.mediaPath, take.createdAt, shot.visualPrompt,
    shot.selectedImageTakeId, resolveShotTrimWindow(shot), beats]);
  return { key, stamp, beats };
}

function read(target: Target) {
  try {
    const { key, stamp, beats } = context(target);
    const stored = verdict.parse(JSON.parse(localStorage.getItem(key) ?? "null"));
    return stored.stamp === stamp && stored.marks.length === beats.length ? stored : null;
  } catch { return null; }
}

export function failedReview(target: Target) {
  return read(target)?.marks.includes("fail") ?? false;
}

export function CandidateReview(props: Target & { seek: (time: number) => void; changed: () => void }) {
  const { projectId, shot, take } = props;
  const { key, stamp, beats } = context(props);
  const [saved, setSaved] = useState<Verdict | null>(() => read(props));
  const [marks, setMarks] = useState<string[]>(() => saved?.marks ?? beats.map(() => ""));
  const [note, setNote] = useState(saved?.note ?? "");
  const [screening, setScreening] = useState(saved?.screening ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const win = resolveShotTrimWindow(shot);
  const dirty = !saved || saved.note !== note || saved.screening !== screening || saved.marks.join() !== marks.join();
  const failed = marks.includes("fail");
  const ready = !busy && marks.every(Boolean) && (!failed || note.trim());
  const button = "btn-secondary text-[11px] px-2 py-1 disabled:opacity-50";

  async function inspect() {
    setBusy(true);
    setError("");
    try {
      const res = await getDesktopClient().inspectShotVisuals({ projectId, shotId: shot.id, candidateTakeId: take.id });
      if (res.ok) setScreening([res.noteText ?? res.message, ...(res.issues ?? [])].join(" "));
      else setError(res.message);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  function save() {
    if (!ready) return;
    try {
      const result = verdict.parse({ stamp, marks, note, checkedAt: new Date().toISOString(), screening });
      localStorage.setItem(key, JSON.stringify(result));
      setSaved(result);
      props.changed();
      setError("");
    } catch { setError("未能保存审片记录，请检查本机存储空间。"); }
  }

  return (
    <section data-testid="candidate-review" className="rounded-lg border border-[var(--border-subtle)] p-3 space-y-2 text-xs">
      <div className="flex items-center gap-2">
        <strong>版本 {take.versionNumber} · 逐拍审片</strong>
        <button type="button" className={button} disabled={busy} onClick={inspect} data-testid="candidate-local-qc">
          {busy ? "正在抽帧…" : "初筛此版本"}
        </button>
        <span className="text-[var(--text-muted)]">仅检查连戏和色彩，动作由作者确认</span>
      </div>
      {screening && <p data-testid="candidate-screening">{screening}</p>}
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
              <button key={value} type="button" data-testid={`${value}-beat-${i}`} aria-pressed={marks[i] === value}
                className={button + " shrink-0 aria-pressed:bg-[var(--accent-primary)] aria-pressed:text-white"}
                onClick={() => setMarks(marks.map((v, n) => n === i ? value : v))}>
                {value === "pass" ? "达标" : "需返修"}
              </button>
            ))}
          </div>
        );
      })}
      <textarea data-testid="candidate-review-note" aria-label="审片意见" className="input-field w-full"
        placeholder="指出哪一拍、实际画面和修改要求。需返修时必填。" value={note} maxLength={1200}
        onChange={e => setNote(e.target.value)} />
      <button type="button" className={button} data-testid="save-candidate-review" disabled={!ready || !dirty} onClick={save}>保存审片结论</button>
      <span role="status" className="ml-2">{dirty ? "逐拍确认后保存到本机" : failed ? "已记录需返修，当前对比篮暂停采用此版" : "已记录达标，可确认采用"}</span>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function reviewKey(target: Target) {
  const { key, stamp } = context(target);
  return key + stamp;
}
