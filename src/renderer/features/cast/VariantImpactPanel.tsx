import { useMemo, useState } from "react";
import { analyzeAssetReworkImpact } from "@shared/rework-impact";
import type { Asset, ProjectWorkspace } from "@shared/types/domain";
import { useStudioStore } from "../../store/useStudioStore";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";

export function VariantImpactPanel({ workspace, asset, variantId }: { workspace: ProjectWorkspace; asset: Asset; variantId: string }) {
  const impact = useMemo(
    () => analyzeAssetReworkImpact(workspace, asset.id, variantId),
    [workspace, asset.id, variantId],
  );
  const jump = useStudioStore((store) => store.jumpToShot);
  const openSelectedRework = useAiGenerationStore((store) => store.openSelectedRework);
  const selectionKey = JSON.stringify([workspace.dirPath, workspace.project.id, asset.id, variantId]);
  const [selection, setSelection] = useState<{ key: string; ids: string[] }>({ key: selectionKey, ids: [] });
  if (!impact) return null;

  const selected = selection.key === selectionKey ? selection.ids : [];
  const possibleItems = impact.review;
  const eligible = new Set([...impact.direct, ...possibleItems].map(({ shot }) => shot.id));
  const selectedShots = workspace.shots.filter((shot) => eligible.has(shot.id) && selected.includes(shot.id));
  const batches = workspace.episodes.map(ep => ({
    episode: ep, ids: selectedShots.filter(s => s.episodeId === ep.id).map(s => s.id),
    cues: (ep.subtitleCues ?? []).filter(c => [asset.name, impact.asset.variants?.find(v => v.id === variantId)?.label]
      .some(word => word?.trim() && (c.text + " " + (c.speaker ?? "")).includes(word))),
  }));

  return (
    <details className="rounded-md border border-[var(--border-subtle)] p-2">
      <summary>
        查看造型引用与待核影响（明确 {impact.direct.length} · 疑似 {possibleItems.length}
        {impact.keepFrozen.length > 0 ? ` · 冻结保护 ${impact.keepFrozen.length}` : ""}）
      </summary>
      <p>影响不等于必须重做。未标记引用不代表画面无影响；已采用与已签核冻结分集保持原样。</p>
      {([["明确绑定", impact.direct], ["疑似或接缝待核", possibleItems]] as const).map(([title, items]) => (
        <div key={title}>
          <strong>{title}</strong>
          {items.length ? items.map(({ shot, episodeTitle, reasons }) => (
            <div key={shot.id} className="flex flex-wrap items-center gap-2">
              <label>
                <input
                  type="checkbox"
                  checked={selected.includes(shot.id)}
                  onChange={(event) =>
                    setSelection({
                      key: selectionKey,
                      ids: event.target.checked ? [...selected, shot.id] : selected.filter((id) => id !== shot.id),
                    })
                  }
                />{" "}
                选择本镜
              </label>
              <span>{episodeTitle} · {shot.title}：{reasons.join("、")}</span>
              <button type="button" className="underline" onClick={() => void jump(shot.id)}>到本镜选择造型和生成候选</button>
            </div>
          )) : <span> 无</span>}
        </div>
      ))}
      {impact.unknown.length > 0 && (
        <div>
          <strong>文字或同名线索，需人工确认</strong>
          {impact.unknown.map(({ shot, episodeTitle, reasons }) => (
            <div key={shot.id}>{episodeTitle} · {shot.title}：{reasons.join("、")}
              <button type="button" className="underline" onClick={() => void jump(shot.id)}>核对镜头</button>
            </div>
          ))}
        </div>
      )}
      {impact.keepFrozen.length > 0 && (
        <div data-testid="frozen-episodes-guard">
          <strong>已签核冻结保护（零写入）</strong>
          {impact.keepFrozen.map(({ shot, episodeTitle, reasons }) => (
            <div key={shot.id}>{episodeTitle} · {shot.title}：{reasons.join("、")}</div>
          ))}
        </div>
      )}
      <p>其余 {impact.untouchedCount} 镜未发现明确引用，仍需按画面人工核对。</p>
      {batches.filter(b => b.cues.length).map(({episode, cues}) =>
        <p key={episode.id}>{episode.title} · 外部字幕 {cues.length} 条可能相关
          （{cues.slice(0, 4).map(c => c.startSec.toFixed(2) + " 秒").join("、")}）。请按当前剪点核对，不按字幕自动指定镜头。</p>)}
      <p>可跨集勾选，按集单独准备和确认。只使用当前绑定的造型，未勾选镜头不会加入。</p>
      {!selectedShots.length && <button type="button" disabled>为所选镜头准备候选</button>}
      {batches.filter(b => b.ids.length).map(({episode, ids}) =>
        <button type="button" key={episode.id} className="btn-secondary"
          onClick={() => { void openSelectedRework(episode.id, ids); }}>
          为所选镜头准备候选 · {episode.title}（{ids.length} 镜）
        </button>)}
    </details>
  );
}
