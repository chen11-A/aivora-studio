import { resolveActivePreservedNativeAudio, resolveActiveVisualTake, isSvgPlaceholderPath, resolveEffectiveSpeechTake } from "@shared/media-selection";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import type { SampleCoverage } from "@shared/types/creative-decision";
import { sampleRisksForShot } from "@shared/creative-risks";
import { getDesktopClient } from "../../lib/desktop-client";

// Coverage is editorial history, never an authorization. Suggest only one context at a time.
function suggest(shots: Shot[], ws: ProjectWorkspace, coverage: SampleCoverage[]) {
  const states = shots.map((shot, i) => {
    const visual = resolveActiveVisualTake(shot, ws.takes);
    const ready = !!visual?.mediaSha256 && !isSvgPlaceholderPath(visual.mediaPath);
    const speech = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets);
    const preserved = resolveActivePreservedNativeAudio(shot, !!speech.take);
    const native = shot.audioMode === "native_dialogue" && shot.nativeAudioEnabled !== false &&
      visual?.kind === "video" && visual.hasAudio;
    const voiceGap = !!(shot.dialogue.trim() || shot.dialogueTurns?.length) &&
      !native && !preserved?.capturedDialogue.trim() && !(speech.take && speech.status.state === "ready");
    const lipsGap = !!shot.lipsyncRequired && visual?.kind !== "video";
    const candidate = !ready && ws.takes.some(t => t.shotId === shot.id && !t.rejected && t.mediaSha256 &&
      (t.kind === "image" || t.kind === "video") && !isSvgPlaceholderPath(t.mediaPath));
    const risks = sampleRisksForShot(shot, shots[i - 1]);
    if (voiceGap) risks.push("缺有效对白");
    if (lipsGap) risks.push("口型缺动态画面");
    return { shot, ready, risks, candidate, voiceGap, lipsGap };
  });
  const accepted = coverage.filter(c => c.status === "accepted");
  const prior = new Set(accepted.flatMap(c => c.risks));
  const ranked = states.map(({ shot, risks, voiceGap, lipsGap }, i) => {
    const context = states.slice(Math.max(0, i - 1), i + 2);
    const covered = !voiceGap && !lipsGap && accepted.some(c => context.every(s => c.shotIds.includes(s.shot.id)));
    const unseen = risks.filter(r => !prior.has(r));
    const returned = coverage.some(c => c.status === "returned" && c.shotIds.length === 1 &&
      c.shotIds[0] === shot.id && !accepted.some(a => a.revision > c.revision && a.shotIds.includes(shot.id)));
    const gaps = context.filter(s => !s.ready && !s.candidate);
    const seconds = gaps.reduce((sum, s) => sum + s.shot.durationSec, 0);
    return { i, risks, context, unseen, covered, returned, gaps, seconds };
  });
  return ranked.filter(r => !r.covered && (r.risks.length || r.returned)).sort((a, b) =>
    Number(b.returned) - Number(a.returned) ||
    Number(!!b.unseen.length) - Number(!!a.unseen.length) ||
    a.gaps.length - b.gaps.length || b.unseen.length - a.unseen.length ||
    b.risks.length - a.risks.length || a.seconds - b.seconds)[0];
}

export function CreativeSampleRange({ workspace, shots, activeShotId, ids, select, busy, blocked, coverage }: {
  coverage: SampleCoverage[];
  workspace: ProjectWorkspace;
  shots: Shot[];
  activeShotId: string | null;
  ids: string[];
  select: (start: string, end: string) => void;
  busy: boolean;
  blocked?: string;
}) {
  const risk = suggest(shots, workspace, coverage);
  const first = shots.findIndex(s => s.id === ids[0]);
  const last = ids[ids.length - 1] ?? "";
  const label = (s: Shot) => (s.orderIndex + 1) + " · " + s.title + (s.id === activeShotId ? "（当前镜）" : "");
  const url = (path: string) => getDesktopClient().mediaUrl(workspace.project.id, path);
  return <fieldset disabled={busy} className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <label>起镜 <select className="input-field max-w-44" value={ids[0] ?? ""}
        onChange={e => select(e.target.value, e.target.value)}>
        <option value="">回到已记录片段</option>
        {shots.map(s => <option key={s.id} value={s.id}>{label(s)}</option>)}
      </select></label>
      <label>止镜 <select className="input-field max-w-44" value={last} disabled={first < 0}
        onChange={e => select(ids[0]!, e.target.value)}>
        {first < 0 && <option value="">先选起镜</option>}
        {shots.slice(first).map(s => <option key={s.id} value={s.id}>{label(s)}</option>)}
      </select></label>
    </div>
    {risk && <div className="space-y-1 text-xs">
      <button type="button" className="btn-secondary"
        onClick={() => select(risk.context[0]!.shot.id, risk.context[risk.context.length - 1]!.shot.id)}>
        选看第 {shots[risk.i]!.orderIndex + 1} 镜及相邻镜 · {risk.risks.join("、") || "作者退回"}
      </button>
      <p>连看范围 {risk.context.map(s => s.shot.orderIndex + 1).join(" → ")} ·
        {risk.unseen.length ? " 既有认可未覆盖 " + risk.unseen.join("、") : " 仅核对本段表现"}</p>
      {risk.returned && <p>仅第 {shots[risk.i]!.orderIndex + 1} 镜有单镜退回记录，请核对原因。相邻镜仅供连看。</p>}
      <p>{risk.gaps.length
        ? "缺画面 " + risk.gaps.map(s => s.shot.orderIndex + 1).join("、") + "（约 " +
          risk.seconds.toFixed(1) + " 秒），先补本地素材。以缺镜数和秒数比较工作量，费用以制作单为准。"
        : "建议新增画面 0 镜，先复用或核对现有素材。"}</p>
      {risk.context.map(s => <div key={s.shot.id}>
        第 {s.shot.orderIndex + 1} 镜 · {s.ready ? "复用采用版" : s.candidate ? "先审候选，未采用" : "待补画面"}
        {s.voiceGap && " · 待补对白"}{s.lipsGap && " · 口型待补动态画面"}
      </div>)}
      <p>仅选择连看范围，不下单。逐镜源片无法确认裁点、混音或口型，请在时间轴正常速度连看。</p>
    </div>}
    {!blocked && !!ids.length && <details>
      <summary className="cursor-pointer">逐镜查看已采用源素材 · 裁点和混音请在时间轴连看</summary>
      <div className="grid gap-3">
        {ids.map(id => {
          const s = shots.find(item => item.id === id);
          if (!s) return null;
          const visual = resolveActiveVisualTake(s, workspace.takes);
          if (!visual || isSvgPlaceholderPath(visual.mediaPath)) return null;
          const speech = resolveEffectiveSpeechTake(s, workspace.takes, workspace.assets).take;
          return <figure key={id}>
            <figcaption>{label(s)} · 画面 V{visual.versionNumber}{speech && " · 配音 V" + speech.versionNumber}</figcaption>
            {visual.kind === "video"
              ? <video className="max-h-40 max-w-full" controls preload="none" src={url(visual.mediaPath)} />
              : <img className="max-h-40 max-w-full" alt={s.title} loading="lazy" src={url(visual.mediaPath)} />}
            {speech && <audio controls preload="none" src={url(speech.mediaPath)} />}
          </figure>;
        })}
      </div>
    </details>}
  </fieldset>;
}
