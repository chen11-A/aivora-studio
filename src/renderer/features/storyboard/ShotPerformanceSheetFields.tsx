import { Plus, Trash2 } from "lucide-react";
import type { ShotPerformanceBeat, ShotPerformanceSheet } from "@shared/types/performance-sheet";

export function ShotPerformanceSheetFields(props: {
  draft: ShotPerformanceSheet;
  onUpdateDraft: (patch: Partial<ShotPerformanceSheet>) => void;
  onUpdateBeat: (index: number, patch: Partial<ShotPerformanceBeat>) => void;
  onAddBeat: () => void;
  onRemoveBeat: (index: number) => void;
}) {
  const { draft, onUpdateDraft, onUpdateBeat, onAddBeat, onRemoveBeat } = props;

  return (
    <>
      <label className="flex flex-col gap-0.5">
        <span className="text-[10px] font-medium text-[var(--text-secondary)]">1. 表演意图</span>
        <textarea
          data-testid="perf-intent-input"
          rows={2}
          value={draft.intent}
          onChange={(e) => onUpdateDraft({ intent: e.target.value })}
          className="input-field px-2 py-1 text-[11px] leading-snug resize-y"
          placeholder="观众通过可见动作感受到什么心理或事件推进"
        />
      </label>

      <label className="flex flex-col gap-0.5">
        <span className="text-[10px] font-medium text-[var(--text-secondary)]">2. 开场状态</span>
        <textarea
          data-testid="perf-opening-input"
          rows={2}
          value={draft.openingState}
          onChange={(e) => onUpdateDraft({ openingState: e.target.value })}
          className="input-field px-2 py-1 text-[11px] leading-snug resize-y"
          placeholder="开拍瞬间人物姿态、朝向、手部与道具位置"
        />
      </label>

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] font-medium text-[var(--text-secondary)]">
            3. 顺序动作节拍（谁先动、停多久、谁后动）
          </span>
          <button
            type="button"
            onClick={onAddBeat}
            className="text-[10px] text-[var(--accent-primary-text)] hover:underline inline-flex items-center gap-0.5 cursor-pointer whitespace-nowrap shrink-0"
          >
            <Plus className="w-3 h-3 shrink-0" />
            加一拍
          </button>
        </div>
        {draft.beats.map((beat, idx) => (
          <div key={idx} className="flex items-start gap-1">
            <input
              type="text"
              value={beat.timeRange ?? ""}
              onChange={(e) => onUpdateBeat(idx, { timeRange: e.target.value })}
              placeholder={`拍${idx + 1}`}
              className="input-field w-20 h-7 px-1.5 text-[10px] tabular-nums shrink-0"
            />
            <textarea
              rows={2}
              value={beat.action}
              onChange={(e) => onUpdateBeat(idx, { action: e.target.value })}
              className="input-field flex-1 px-2 py-1 text-[11px] leading-snug resize-y"
              placeholder="写能看见的动作变化与停顿"
            />
            {draft.beats.length > 1 && (
              <button
                type="button"
                aria-label="删除此拍"
                onClick={() => onRemoveBeat(idx)}
                className="p-1 text-[var(--text-muted)] hover:text-[var(--accent-danger-text)] cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            )}
          </div>
        ))}
      </div>

      <label className="flex flex-col gap-0.5">
        <span className="text-[10px] font-medium text-[var(--text-secondary)]">
          4a. 必须保持（每行一条：固定机位、背景不动、闭口、特征不跳位等）
        </span>
        <textarea
          data-testid="perf-keep-input"
          rows={2}
          value={draft.keepConstraints.join("\n")}
          onChange={(e) =>
            onUpdateDraft({
              keepConstraints: e.target.value.split(/\r?\n/),
            })
          }
          className="input-field px-2 py-1 text-[11px] leading-snug resize-y"
        />
      </label>

      <label className="flex flex-col gap-0.5">
        <span className="text-[10px] font-medium text-[var(--text-secondary)]">
          4b. 收镜状态（本镜计划落点）
        </span>
        <textarea
          data-testid="perf-ending-input"
          rows={2}
          value={draft.endingState}
          onChange={(e) => onUpdateDraft({ endingState: e.target.value })}
          className="input-field px-2 py-1 text-[11px] leading-snug resize-y"
          placeholder="结束瞬间人物姿态、视线或道具落点"
        />
      </label>
    </>
  );
}
