import { ImagePlus, Save, Sparkles } from "lucide-react";

type Props = {
  baking: boolean;
  savingDraft: boolean;
  onCancel: () => void;
  onSaveDraft: () => void;
  onBakeAndGenFirstFrame: () => void;
  onBakeAndApply: () => void;
};

/** 3D 沙盘底栏：取消 / 仅保存草稿 / 烘焙并去生真实首帧 / 烘焙并应用。 */
export function SpatialStageFooter(props: Props) {
  const { baking, savingDraft, onCancel, onSaveDraft, onBakeAndGenFirstFrame, onBakeAndApply } = props;
  return (
    <footer className="h-13 px-4 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-between gap-3 shrink-0">
      <span className="text-[11px] text-[var(--text-muted)] truncate">
        烘焙生成 H.264 运镜参考 MP4，同时向首帧生图与生视频注入 3D 构图与 180° 空间轴线。
      </span>
      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          disabled={baking}
          onClick={onCancel}
          className="aivora-pressable h-8 px-3 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[12px] text-[var(--text-secondary)] cursor-pointer"
        >
          取消
        </button>
        <button
          type="button"
          data-testid="spatial-save-draft-btn"
          disabled={baking || savingDraft}
          onClick={onSaveDraft}
          className="aivora-pressable h-8 px-3 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[12px] text-[var(--text-secondary)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          <Save className="w-3.5 h-3.5" />
          <span>仅保存草稿</span>
        </button>
        <button
          type="button"
          data-testid="spatial-bake-and-gen-first-frame-btn"
          disabled={baking}
          onClick={onBakeAndGenFirstFrame}
          className="aivora-pressable h-8 px-3.5 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          title="烘焙 3D 构图参考后，立即打开首帧生图确认框（锁定角色+3D构图重绘成真实国漫首帧）"
        >
          <ImagePlus className="w-3.5 h-3.5" />
          <span>烘焙并去生真实首帧</span>
        </button>
        <button
          type="button"
          data-testid="spatial-bake-apply-btn"
          disabled={baking}
          onClick={onBakeAndApply}
          className="aivora-pressable h-8 px-4 rounded-lg bg-[var(--accent-primary)] hover:opacity-95 text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>{baking ? "正在烘焙 MP4…" : "烘焙 3D 运镜参考并应用"}</span>
        </button>
      </div>
    </footer>
  );
}
