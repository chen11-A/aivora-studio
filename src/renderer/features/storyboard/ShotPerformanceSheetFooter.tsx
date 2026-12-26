import { Check, Copy, ExternalLink } from "lucide-react";

export function ShotPerformanceSheetFooter(props: {
  dirty: boolean;
  saving?: boolean;
  hasSavedSheet: boolean;
  isPersistedStale: boolean;
  copiedMode: string | null;
  onClear: () => void;
  onCopyDraft: () => void;
  onReviewFlow: () => void;
  onAcceptSave: () => void;
}) {
  const {
    dirty,
    saving = false,
    hasSavedSheet,
    isPersistedStale,
    copiedMode,
    onClear,
    onCopyDraft,
    onReviewFlow,
    onAcceptSave,
  } = props;

  return (
    <>
      {dirty && (
        <div
          data-testid="performance-sheet-unsaved-hint"
          className="text-[10px] text-[var(--accent-primary-text)] bg-[var(--accent-primary-soft)] border border-[var(--accent-primary-border)] rounded-md px-2 py-1 leading-snug"
        >
          草稿尚未保存。保存后才能转交 Flow。「复制草稿」仅供编辑。
        </div>
      )}

      <div className="flex items-center justify-between gap-1.5 pt-1 border-t border-[var(--border-subtle)] flex-wrap">
        <div className="flex items-center gap-1 flex-wrap">
          {hasSavedSheet && (
            <button
              type="button"
              disabled={saving}
              onClick={onClear}
              className="btn-secondary h-6 px-2 text-[10px] text-[var(--text-muted)]"
              title="永久清除本镜表演单，后续生成使用原画面描述"
            >
              清除并改用原描述
            </button>
          )}
          {dirty && (
            <button
              type="button"
              data-testid="btn-copy-perf-draft"
              onClick={onCopyDraft}
              className="btn-secondary h-6 px-2 text-[10px]"
              title="仅复制当前未保存的草稿供编辑，不转交给 Flow"
            >
              {copiedMode === "draft-copy" ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
              <span>{copiedMode === "draft-copy" ? "已复制草稿" : "复制草稿"}</span>
            </button>
          )}
          <button
            type="button"
            data-testid="btn-review-perf-flow"
            disabled={dirty || saving || isPersistedStale || !hasSavedSheet}
            title={dirty || saving || !hasSavedSheet ? "请先保存表演单" :
              isPersistedStale ? "请先核对旧表演单" : "在本机核对文字和参考图，无需 API 密钥"}
            onClick={onReviewFlow}
            className="btn-secondary h-6 px-2 text-[10px] disabled:opacity-60"
          >
            <ExternalLink className="w-3 h-3" />
            <span>核对本镜并转交 Flow</span>
          </button>
        </div>
        <button
          type="button"
          data-testid="btn-accept-performance-sheet"
          disabled={saving}
          onClick={onAcceptSave}
          className="btn-primary h-6 px-2.5 text-[11px]"
        >
          <Check className="w-3 h-3" />
          <span>{saving ? "保存中…" : hasSavedSheet ? "保存表演单" : "采纳保存"}</span>
        </button>
      </div>
    </>
  );
}
