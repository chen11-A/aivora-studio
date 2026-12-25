import { useState } from "react";
import { analyzeVariantImpact } from "@shared/asset-impact";
import type { Asset, ProjectWorkspace } from "@shared/types/domain";
import { useStudioStore } from "../../store/useStudioStore";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";

export function VariantImpactPanel({ workspace, asset, variantId }: { workspace: ProjectWorkspace; asset: Asset; variantId: string }) {
  const impact = analyzeVariantImpact(workspace, asset, variantId);
  const jump = useStudioStore((store) => store.jumpToShot);
  const openSelectedRework = useAiGenerationStore((store) => store.openSelectedRework);
  const selectionKey = `${workspace.project.id}:${asset.id}:${variantId}`;
  const [selection, setSelection] = useState<{ key: string; ids: string[] }>({ key: selectionKey, ids: [] });
  const selected = selection.key === selectionKey ? selection.ids : [];
  const eligible = new Set([...impact.explicit, ...impact.possible].map(({ shot }) => shot.id));
  const selectedShots = workspace.shots.filter((shot) => eligible.has(shot.id) && selected.includes(shot.id));
  const episodeId = selectedShots[0]?.episodeId;
  const singleEpisode = Boolean(episodeId) && selectedShots.every((shot) => shot.episodeId === episodeId);
  const label = (id: string) => workspace.episodes.find((episode) => episode.id === id)?.title ?? "未知分集";
  return <details className="rounded-md border border-[var(--border-subtle)] p-2">
    <summary>查看造型引用与待核影响（明确 {impact.explicit.length} · 疑似 {impact.possible.length}）</summary>
    <p>影响不等于必须重做。未标记引用不代表画面无影响；已采用与已发布版本保持原样。</p>
    {([['明确绑定', impact.explicit], ['疑似或接缝待核', impact.possible]] as const).map(([title, items]) => <div key={title}>
      <strong>{title}</strong>
      {items.length ? items.map(({ shot, reasons }) => <div key={shot.id} className="flex flex-wrap items-center gap-2">
        <label><input type="checkbox" checked={selected.includes(shot.id)} onChange={(event) => setSelection({ key: selectionKey, ids: event.target.checked ? [...selected, shot.id] : selected.filter((id) => id !== shot.id) })} /> 选择本镜</label>
        <span>{label(shot.episodeId)} · {shot.title}：{reasons.join("、")}</span>
        <button type="button" className="underline" onClick={() => void jump(shot.id)}>到本镜选择造型和生成候选</button>
      </div>) : <span> 无</span>}
    </div>)}
    <p>其余 {impact.unclassified.length} 镜未发现明确引用，仍需按画面人工核对。</p>
    <p>候选按各镜当前绑定的造型生成；若要使用新造型，请先在该镜绑定。一次选择同一分集的镜头。</p>
    <button type="button" disabled={!singleEpisode} onClick={() => { if (episodeId) void openSelectedRework(episodeId, selectedShots.map((shot) => shot.id)); }}>为所选镜头准备候选</button>
  </details>;
}
