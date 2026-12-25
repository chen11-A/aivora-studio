import { Redo2, Undo2 } from "lucide-react";
import { selectEpisodeHistorySummary, useEditHistoryStore } from "../store/useEditHistoryStore";
import { useStudioStore } from "../store/useStudioStore";

/**
 * Global topbar Undo/Redo buttons with episode-scoped command count and latest action label tooltip.
 */
export function StudioTopbarUndoButtons() {
  const projectId = useStudioStore((s) => s.workspace?.project.id ?? null);
  const activeEpisodeId = useStudioStore((s) => s.activeEpisodeId);
  const undoStack = useEditHistoryStore((s) => s.undoStack);
  const redoStack = useEditHistoryStore((s) => s.redoStack);
  const undo = useEditHistoryStore((s) => s.undo);
  const redo = useEditHistoryStore((s) => s.redo);

  const summary = selectEpisodeHistorySummary({ undoStack, redoStack }, projectId, activeEpisodeId);

  if (!projectId) return null;

  return (
    <div className="hidden md:flex items-center gap-0.5 shrink-0" data-testid="global-undo-redo-group">
      <button
        type="button"
        data-testid="btn-global-undo"
        disabled={summary.undoCount === 0}
        onClick={() => void undo()}
        title={summary.nextUndoLabel ? `撤销：${summary.nextUndoLabel} (Ctrl+Z)` : "暂无可撤销操作 (Ctrl+Z)"}
        className="btn-secondary px-1.5 disabled:opacity-40"
      >
        <Undo2 className="w-3.5 h-3.5 shrink-0" />
        {summary.nextUndoLabel && (
          <span className="hidden 2xl:inline max-w-[76px] truncate text-[11px]">
            {summary.nextUndoLabel}
          </span>
        )}
      </button>
      <button
        type="button"
        data-testid="btn-global-redo"
        disabled={summary.redoCount === 0}
        onClick={() => void redo()}
        title={summary.nextRedoLabel ? `重做：${summary.nextRedoLabel} (Ctrl+Y)` : "暂无可重做操作 (Ctrl+Y)"}
        className="btn-secondary px-1.5 disabled:opacity-40"
      >
        <Redo2 className="w-3.5 h-3.5 shrink-0" />
      </button>
    </div>
  );
}
