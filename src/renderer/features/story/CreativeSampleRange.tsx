import { resolveActiveVisualTake, isSvgPlaceholderPath, resolveEffectiveSpeechTake } from "@shared/media-selection";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import type { SampleCoverage } from "@shared/types/creative-decision";
import { returnedRanges, suggestSample } from "@shared/director-sample";
import { getDesktopClient } from "../../lib/desktop-client";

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
  const risk = suggestSample(shots, workspace, coverage);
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
    {returnedRanges(shots, coverage).map(r => <div key={r.revision} className="text-xs space-y-1">
      <button type="button" className="btn-secondary" disabled={!r.contiguous}
        onClick={() => select(r.shotIds[0]!, r.shotIds[r.shotIds.length - 1]!)}>
        复看退回范围 {r.label} · 记录 {r.revision}
      </button>
      <p>{r.note} {r.contiguous ? "请按原范围复核。局部认可不会解除整段退回。" : "原镜组已变化，不能自动扩大或缩小复看范围。"}</p>
    </div>)}
    {risk && <div className="space-y-1 text-xs">
      <button type="button" className="btn-secondary"
        onClick={() => select(risk.context[0]!.shot.id, risk.context[risk.context.length - 1]!.shot.id)}>
        选看第 {shots[risk.i]!.orderIndex + 1} 镜及相邻镜 · {risk.risks.join("、") || "作者退回"}
      </button>
      <p>连看范围 {risk.context.map(s => s.shot.orderIndex + 1).join(" → ")} ·
        {risk.unseen.length ? " 既有认可未覆盖 " + risk.unseen.join("、") : " 仅核对本段表现"}</p>
      <p>{risk.gaps.length
        ? "缺画面 " + risk.gaps.map(s => s.shot.orderIndex + 1).join("、") + "（约 " +
          risk.seconds.toFixed(1) + " 秒），先补本地素材。此处未取报价。请在制作单比较当前任务的逐镜估价和新增风险。"
        : "建议新增画面 0 镜，先复用或核对现有素材。"}</p>
      {risk.context.map(s => <div key={s.shot.id}>
        第 {s.shot.orderIndex + 1} 镜 · {s.ready ? "复用采用版" : s.candidate ? "先审候选，未采用" : "待补画面"}
        {s.voiceGap && " · 待补对白"}{s.lipsRequired && " · " + (s.lipIssue ?? "口型来源可核，需逐帧审看")}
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
