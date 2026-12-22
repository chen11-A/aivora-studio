import { ArrowLeftRight, Crosshair, Download, Redo2, Undo2 } from "lucide-react";

/**
 * Compact v3 spatial stage toolbar actions: Undo/Redo, 1-click OTS reverse shot pair,
 * fSpy orthogonal perspective calibration toggle, and Wan VACE / CameraCtrl / Uni3C export pack.
 */
export function SpatialV3ToolbarActions(props: {
  canUndo: boolean;
  canRedo: boolean;
  calibrating: boolean;
  hasTwoActors: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onReverseOts: () => void;
  onToggleCalibrate: () => void;
  onExportOpenPack: () => void;
}) {
  return (
    <div className="flex items-center gap-1 shrink-0">
      <button
        type="button"
        data-testid="spatial-undo-btn"
        aria-label="撤销"
        disabled={!props.canUndo}
        onClick={props.onUndo}
        title="撤销 (Ctrl+Z)"
        className="h-7 w-7 rounded-md bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] disabled:opacity-35 inline-flex items-center justify-center border border-[var(--border-subtle)] cursor-pointer"
      >
        <Undo2 className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        data-testid="spatial-redo-btn"
        aria-label="重做"
        disabled={!props.canRedo}
        onClick={props.onRedo}
        title="重做 (Ctrl+Shift+Z)"
        className="h-7 w-7 rounded-md bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] disabled:opacity-35 inline-flex items-center justify-center border border-[var(--border-subtle)] cursor-pointer"
      >
        <Redo2 className="w-3.5 h-3.5" />
      </button>
      {props.hasTwoActors && (
        <button
          type="button"
          data-testid="spatial-ots-reverse-btn"
          onClick={props.onReverseOts}
          title="一键生成双人过肩正反打（保持180°安全轴线）"
          className="h-7 px-2 rounded-md bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[11px] inline-flex items-center gap-1 cursor-pointer"
        >
          <ArrowLeftRight className="w-3.5 h-3.5" />
          <span className="hidden xl:inline">反打</span>
        </button>
      )}
      <button
        type="button"
        data-testid="spatial-fspy-btn"
        onClick={props.onToggleCalibrate}
        title="fSpy 透视标定（红X/绿Z双灭点反求焦距与俯仰角）"
        className={`h-7 px-2 rounded-md border text-[11px] inline-flex items-center gap-1 cursor-pointer ${
          props.calibrating
            ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)]"
            : "bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border-[var(--border-subtle)]"
        }`}
      >
        <Crosshair className="w-3.5 h-3.5" />
        <span className="hidden xl:inline">透视</span>
      </button>
      <button
        type="button"
        data-testid="spatial-export-open-pack-btn"
        onClick={props.onExportOpenPack}
        title="导出开源控镜包（Wan 2.2 VACE / CameraCtrl / Uni3C）"
        className="h-7 px-2 rounded-md bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[11px] inline-flex items-center gap-1 cursor-pointer"
      >
        <Download className="w-3.5 h-3.5" />
        <span className="hidden xl:inline">控镜包</span>
      </button>
    </div>
  );
}
