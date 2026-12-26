import { useState } from "react";
import { DirectorAssistantPanel } from "../script/DirectorAssistantPanel";
import { useStudioStore } from "../../store/useStudioStore";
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

function storedVerdict(target: Target) {
  try {
    const record = verdict.parse(JSON.parse(localStorage.getItem(context(target).key) ?? "null"));
    const [sha, path, created] = JSON.parse(record.stamp);
    const take = target.take;
    return sha === (take.mediaSha256 ?? null) && path === take.mediaPath && created === (take.createdAt ?? null) ? record : null;
  } catch { return null; }
}

function read(target: Target) {
  const { stamp, beats } = context(target);
  const stored = storedVerdict(target);
  return stored?.stamp === stamp && stored.marks.length === beats.length ? stored : null;
}

export function failedReview(target: Target) {
  // Updating the plan does not repair the existing video bytes.
  return storedVerdict(target)?.marks.includes("fail") ?? false;
}

function RepairDraft({ target, result }: { target: Target; result?: Verdict }) {
  const [open, setOpen] = useState(false);
  const workspace = useStudioStore(s => s.workspace);
  const { take, shot, projectId } = target;
  const { beats } = context(target);
  const requested = beats.flatMap((beat, i) => result?.marks[i] === "fail"
    ? [`第${i + 1}拍 ${beat.timeRange} ${beat.action}`] : []);
  const fullQuestion = [
    `请只为本镜视频 v${take.versionNumber} 的未达标动作提出局部返修方案。保留其余节拍、机位、原声和剪点。`,
    "作者审片意见", result?.note, "未达标动作", ...requested,
  ].join("\n");
  const initialQuestion = !result ? "" : fullQuestion.length <= 4000 ? fullQuestion : [
    "请仅返修以下未达标动作，保留机位、原声、剪点及其他节拍。",
    result.note, ...beats.flatMap((beat, i) => result.marks[i] === "fail" ? [`第${i + 1}拍 ${beat.timeRange}`] : []),
  ].join("\n");
  if (!open) return (
    <button type="button" className="btn-secondary text-[11px] ml-2" data-testid={result ? "candidate-review-repair" : "candidate-repair-history"}
      onClick={() => setOpen(true)}>{result ? "预览本镜返修请求" : "查看本版返修记录与撤销"}</button>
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
      {saved && failed && !dirty && <RepairDraft key={saved.checkedAt} target={props} result={saved} />}
      {!saved && storedVerdict(props) && (
        <div role="status">
          画面描述、节拍或裁点已变化，请重新审片。{failedReview(props) && "旧视频仍需返修。"}
          <RepairDraft target={props} />
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

export function reviewKey(target: Target) {
  const { key, stamp } = context(target);
  return key + stamp;
}
