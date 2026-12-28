import { ImagePlus, Save, Sparkles } from "lucide-react";

type Props = {
  baking: boolean;
  savingDraft: boolean;
  onCancel: () => void;
  onSaveDraft: () => void;
  onBakeAndGenFirstFrame: () => void;
  onBakeAndGenEndFrame: () => void;
  onBakeAndApply: () => void;
};

/** 3D 沙盘底栏：取消 / 仅保存草稿 / 烘焙并生真实首帧 / 烘焙并生真实尾帧 / 烘焙并应用。 */
export function SpatialStageFooter(props: Props) {
  const {
    baking,
    savingDraft,
    onCancel,
    onSaveDraft,
    onBakeAndGenFirstFrame,
    onBakeAndGenEndFrame,
    onBakeAndApply,
  } = props;
  return (
    <footer className="h-13 px-4 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] flex items-center justify-between gap-2 shrink-0">
      <span className="text-[11px] text-[var(--text-muted)] truncate">
        推荐闭环：3D 定起/收双机位 → 图像模型重绘真实首/尾帧 → 视频首尾帧桥接。
      </span>
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          disabled={baking}
          onClick={onCancel}
          className="aivora-pressable h-8 px-2.5 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[12px] text-[var(--text-secondary)] cursor-pointer"
        >
          取消
        </button>
        <button
          type="button"
          data-testid="spatial-save-draft-btn"
          disabled={baking || savingDraft}
          onClick={onSaveDraft}
          className="aivora-pressable h-8 px-2.5 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[12px] text-[var(--text-secondary)] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
        >
          <Save className="w-3.5 h-3.5" />
          <span>存草稿</span>
        </button>
        <button
          type="button"
          data-testid="spatial-bake-and-gen-first-frame-btn"
          disabled={baking}
          onClick={onBakeAndGenFirstFrame}
          className="aivora-pressable h-8 px-3 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
          title="以起镜(0s) 3D 构图叠加锁定角色/场景，打开首帧生图确认框重绘真实首帧"
        >
          <ImagePlus className="w-3.5 h-3.5" />
          <span>按起镜生首帧</span>
        </button>
        <button
          type="button"
          data-testid="spatial-bake-and-gen-end-frame-btn"
          disabled={baking}
          onClick={onBakeAndGenEndFrame}
          className="aivora-pressable h-8 px-3 rounded-lg bg-[var(--bg-inset)] hover:bg-[var(--bg-hover)] border border-[var(--accent-primary-border)] text-[var(--accent-primary-text)] text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
          title="以收镜(尾) 3D 构图叠加已锁首帧与角色，打开尾帧生图确认框重绘真实尾帧"
        >
          <ImagePlus className="w-3.5 h-3.5" />
          <span>按收镜生尾帧</span>
        </button>
        <button
          type="button"
          data-testid="spatial-bake-apply-btn"
          disabled={baking}
          onClick={onBakeAndApply}
          className="aivora-pressable h-8 px-3.5 rounded-lg bg-[var(--accent-primary)] hover:opacity-95 text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>{baking ? "正在烘焙 MP4…" : "烘焙参考并应用"}</span>
        </button>
      </div>
    </footer>
  );
}
