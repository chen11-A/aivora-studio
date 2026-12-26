import type { DirectorMergeInspection, DirectorNormalizationItem } from "@shared/director-v33-types";
import { AlertTriangle } from "lucide-react";

export function DirectorFieldConflictsPanel(props: {
  merge: DirectorMergeInspection;
  shotFieldChoices: Record<string, "keep" | "proposal">;
  onChangeChoice: (key: string, choice: "keep" | "proposal") => void;
}) {
  const { merge, shotFieldChoices, onChangeChoice } = props;
  if (!merge.dependencyChanged && !merge.mergeError && merge.conflicts.length === 0) {
    return null;
  }

  const remainingUnchosen = merge.conflicts.filter((item) => !shotFieldChoices[item.key]).length;

  return (
    <section
      aria-label="镜头字段三方冲突"
      data-testid="director-field-conflicts-panel"
      className="rounded-xl border border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)]/50 p-3.5 flex flex-col gap-2.5 text-[12px]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
          <AlertTriangle className="w-4 h-4 text-[var(--accent-amber-text)] shrink-0" />
          <span>字段级三方冲突核对（基线提案 / 作者后续修改 / 新提案）</span>
        </div>
        {merge.conflicts.length > 0 && (
          <span
            data-testid="field-conflicts-remaining"
            className={`px-2 py-0.5 rounded text-[11px] font-medium ${
              remainingUnchosen === 0
                ? "bg-[var(--accent-success-soft)] text-[var(--accent-success-text)]"
                : "bg-[var(--accent-danger-soft)] text-[var(--accent-danger-text)]"
            }`}
          >
            {remainingUnchosen === 0
              ? `全部 ${merge.conflicts.length} 项冲突已选择`
              : `还有 ${remainingUnchosen}/${merge.conflicts.length} 项未选择（未全选禁止采纳）`}
          </span>
        )}
      </div>

      {merge.mergeError && (
        <div
          role="alert"
          data-testid="director-merge-error"
          className="rounded-lg bg-[var(--accent-danger-soft)] border border-[var(--accent-danger-border)] px-3 py-2 text-[11px] text-[var(--accent-danger-text)]"
        >
          {merge.mergeError}
        </div>
      )}

      {merge.preservedAuthorEdits.length > 0 && (
        <div
          data-testid="director-preserved-edits"
          className="rounded-lg bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] px-3 py-1.5 text-[11px] text-[var(--accent-success-ink)]"
        >
          无冲突的作者后续修改已自动保留（{merge.preservedAuthorEdits.length} 项）：
          {merge.preservedAuthorEdits
            .slice(0, 4)
            .map((e) => `${e.shotTitle}·${e.fieldLabel}`)
            .join("、")}
          {merge.preservedAuthorEdits.length > 4 ? " 等" : ""}
        </div>
      )}

      {merge.conflicts.map((item) => {
        const chosen = shotFieldChoices[item.key];
        return (
          <fieldset
            key={item.key}
            data-testid={`field-conflict-${item.key}`}
            className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-3 flex flex-col gap-2"
          >
            <legend className="px-1 text-[12px] font-semibold text-[var(--text-primary)]">
              {item.shotTitle} · {item.fieldLabel}（{item.field}）
            </legend>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px]">
              <div className="rounded bg-[var(--bg-inset)] border border-[var(--border-subtle)] p-2">
                <div className="text-[10px] font-semibold text-[var(--text-muted)] mb-0.5">
                  ① 基线提案
                </div>
                <div className="text-[var(--text-secondary)] break-words">{item.baselineDisplay}</div>
              </div>
              <div className="rounded bg-[var(--accent-primary-soft)]/50 border border-[var(--accent-primary-border)] p-2">
                <div className="text-[10px] font-semibold text-[var(--accent-primary-text)] mb-0.5">
                  ② 作者后续修改
                </div>
                <div className="text-[var(--text-primary)] break-words">{item.currentDisplay}</div>
              </div>
              <div className="rounded bg-[var(--accent-amber-soft)]/60 border border-[var(--accent-amber-border)] p-2">
                <div className="text-[10px] font-semibold text-[var(--accent-amber-text)] mb-0.5">
                  ③ 新提案
                </div>
                <div className="text-[var(--text-primary)] break-words">{item.proposedDisplay}</div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-4 pt-1 text-[11px]">
              <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-[var(--text-primary)]">
                <input
                  type="radio"
                  name={`conflict-${item.key}`}
                  data-testid={`conflict-choice-keep-${item.key}`}
                  checked={chosen === "keep"}
                  onChange={() => onChangeChoice(item.key, "keep")}
                />
                <span>保留作者修改（{item.currentDisplay}）</span>
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-[var(--text-primary)]">
                <input
                  type="radio"
                  name={`conflict-${item.key}`}
                  data-testid={`conflict-choice-proposal-${item.key}`}
                  checked={chosen === "proposal"}
                  onChange={() => onChangeChoice(item.key, "proposal")}
                />
                <span>采用新提案（{item.proposedDisplay}）</span>
              </label>
            </div>
          </fieldset>
        );
      })}
    </section>
  );
}

export function DirectorNormalizationsPanel(props: {
  items: DirectorNormalizationItem[];
}) {
  const { items } = props;
  if (items.length === 0) return null;

  return (
    <section
      aria-label="镜头参数规范化差异"
      data-testid="director-normalizations-panel"
      className="rounded-xl border border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)]/60 p-3 flex flex-col gap-2 text-[11px]"
    >
      <div className="font-semibold text-[var(--accent-amber-ink)] flex items-center gap-1.5">
        <AlertTriangle className="w-3.5 h-3.5 text-[var(--accent-amber-text)] shrink-0" />
        <span>
          检测到 {items.length} 项不支持的景别/运镜/时长建议已被规范化（需在底部勾选确认后才可采纳）
        </span>
      </div>
      <div className="flex flex-col gap-1.5">
        {items.map((item, idx) => (
          <div
            key={`${item.flatShotIndex}-${item.fieldLabel}-${idx}`}
            data-testid={`normalization-item-${idx}`}
            className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2"
          >
            <span className="font-medium text-[var(--text-primary)]">
              {item.shotTitle} · {item.fieldLabel}
            </span>
            <span className="text-[var(--text-secondary)]">
              原值：<strong className="text-[var(--accent-danger-text)]">{item.originalValue}</strong>
              {" → "}
              替代值：<strong className="text-[var(--accent-primary-text)]">{item.replacementValue}</strong>
              <span className="ml-1.5 text-[var(--text-muted)]">（{item.reason}）</span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
