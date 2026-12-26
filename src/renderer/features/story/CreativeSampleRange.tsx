import { resolveActiveVisualTake, isSvgPlaceholderPath, resolveEffectiveSpeechTake } from "@shared/media-selection";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import type { SampleCoverage } from "@shared/types/creative-decision";
import { sampleRisksForShot } from "@shared/creative-risks";
import { getDesktopClient } from "../../lib/desktop-client";

// Pick a contiguous context for the highest-risk shot. Never request a generation or change adoption.
function suggest(shots: Shot[], ws: ProjectWorkspace, coverage: SampleCoverage[]) {
  const ready = shots.map(s => {
    const selected = resolveActiveVisualTake(s, ws.takes);
    return !!selected?.mediaSha256 && !isSvgPlaceholderPath(selected.mediaPath);
  });
  const rated = shots.map((shot, i) => {
    const start = Math.max(0, i - 1);
    const stop = Math.min(shots.length - 1, i + 1);
    const window = shots.slice(start, stop + 1);
    const covered = coverage.some(c => c.status === "accepted" && window.every(s => c.shotIds.includes(s.id)));
    const risks = covered ? [] : sampleRisksForShot(shot, shots[i - 1]);
    const missing = ready.slice(start, stop + 1).filter(v => !v).length;
    return { i, risks, missing };
  });
  return rated.filter(r => r.risks.length).sort((a, b) => a.missing - b.missing || b.risks.length - a.risks.length)[0];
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
    {risk && risk.risks.length > 0 && <button type="button" className="btn-secondary"
      onClick={() => select(shots[Math.max(0, risk.i - 1)]!.id, shots[Math.min(shots.length - 1, risk.i + 1)]!.id)}>
      选看第 {shots[risk.i]!.orderIndex + 1} 镜及相邻镜 · {risk.risks.join("、")}
      {risk.missing ? " · " + risk.missing + " 镜待选画面" : " · 可复用已采用画面"}
    </button>}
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
