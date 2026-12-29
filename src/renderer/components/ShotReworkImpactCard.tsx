import { useMemo, useState } from "react";
import { analyzeShotReworkImpact } from "@shared/rework-impact";
import type { ProjectWorkspace } from "@shared/types/domain";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { useStudioStore } from "../store/useStudioStore";

export function ShotReworkImpactCard({
  workspace,
  shotId,
  onAfterLaunch,
}: {
  workspace: ProjectWorkspace;
  shotId: string;
  onAfterLaunch?: () => void;
}) {
  const impact = useMemo(() => analyzeShotReworkImpact(workspace, shotId), [workspace, shotId]);
  const openSelectedRework = useAiGenerationStore((s) => s.openSelectedRework);
  const jumpToShot = useStudioStore((s) => s.jumpToShot);
  const scopeKey = `${workspace.project.id}:${shotId}`;
  const [selection, setSelection] = useState<{ key: string; ids: string[] }>({ key: scopeKey, ids: [shotId] });
  const selectionIds = selection.key === scopeKey ? selection.ids : [shotId];

  if (!impact) return null;

  const selectableItems = [...impact.direct, ...impact.review].filter((item) => item.episodeId === impact.episodeId);
  const selectedIds = selectionIds.filter(id => selectableItems.some(item => item.shot.id === id));
  const toggleShot = (id: string) => {
    const next = selectedIds.includes(id)
      ? selectedIds.filter((x) => x !== id)
      : [...selectedIds, id];
    setSelection({ key: scopeKey, ids: next });
  };

  return (
    <details
      data-testid="shot-rework-impact-card"
      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5 text-[11px] text-[var(--text-secondary)]"
    >
      <summary className="cursor-pointer font-medium text-[var(--text-primary)] select-none">
        局部返工影响预览（直接 {impact.direct.length} 镜 · 待核 {impact.review.length} 镜 · 其余 {impact.untouchedCount} 镜不动）
      </summary>
      <div className="mt-2 space-y-2">
        <p className="text-[10px] text-[var(--text-muted)]">
          只读依赖分析（零联网、零扣费）。新生成结果一律仅进候选，不会覆盖当前已采用版本或冻结分集。
        </p>

        {impact.episodeNotes.length > 0 && (
          <div className="rounded-md bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] px-2 py-1.5 text-[10px] text-[var(--accent-amber-ink)] space-y-0.5">
            {impact.episodeNotes.map((note, idx) => (
              <div key={idx}>• {note}</div>
            ))}
          </div>
        )}

        <div className="space-y-1">
          {selectableItems.map((item) => {
            const checked = selectedIds.includes(item.shot.id);
            const isTarget = item.shot.id === shotId;
            return (
              <div key={item.shot.id} className="flex items-start justify-between gap-2 border-t border-[var(--border-subtle)]/60 pt-1">
                <label className="flex items-start gap-1.5 min-w-0 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleShot(item.shot.id)}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="font-medium text-[var(--text-primary)]">
                      {isTarget ? "[目标] " : item.effect === "direct" ? "[接缝依赖] " : "[邻镜待核] "}
                      {item.shot.title}
                    </span>
                    <span className="block text-[10px] text-[var(--text-muted)]">{item.reasons.join("；")}</span>
                  </span>
                </label>
                {!isTarget && (
                  <button
                    type="button"
                    onClick={() => void jumpToShot(item.shot.id)}
                    className="shrink-0 text-[10px] text-[var(--accent-primary-text)] hover:underline cursor-pointer"
                  >
                    跳转
                  </button>
                )}
              </div>
            );
          })}
        </div>

        {impact.keepFrozen.length > 0 && (
          <div className="text-[10px] text-[var(--accent-success-text)]">
            已签核冻结保护（零写入）：{impact.keepFrozen.map((item) => `${item.episodeTitle}·${item.shot.title}`).join("、")}
          </div>
        )}

        <div className="flex items-center justify-between pt-1">
          <span className="text-[10px] text-[var(--text-muted)]">其余 {impact.untouchedCount} 镜保持原样</span>
          <button
            type="button"
            data-testid="btn-launch-scoped-rework"
            disabled={selectedIds.length === 0}
            onClick={() => {
              void openSelectedRework(impact.episodeId, selectedIds);
              onAfterLaunch?.();
            }}
            className="btn-secondary h-6 px-2 text-[10px] disabled:opacity-40"
          >
            仅对所选 {selectedIds.length} 镜准备局部候选（首帧图）
          </button>
        </div>
      </div>
    </details>
  );
}
