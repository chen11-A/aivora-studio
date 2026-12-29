import { captureWorkspaceReply } from "../../store/studio-session";
import { useEffect, useRef, useState } from "react";
import { Check, Copy, Grid2x2, Grid3x3, Scissors, Upload, X } from "lucide-react";
import type { GridAssignMode, GridLayout } from "@shared/types/v22-workbench";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

export function GridKeyframeModal(props: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  episodeId: string;
  startShotId: string;
  startShotLabel: string;
}) {
  const reply = captureWorkspaceReply();
  const { open, onClose, projectId, episodeId, startShotId, startShotLabel } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const [layout, setLayout] = useState<GridLayout>("2x2");
  const [mode, setMode] = useState<GridAssignMode>("multi_shot");
  const [prompt, setPrompt] = useState("");
  const [lockedTargetShotIds, setLockedTargetShotIds] = useState<string[]>([]);
  const [targetLabels, setTargetLabels] = useState<string[]>([]);
  const [sceneTitle, setSceneTitle] = useState("");
  const [copied, setCopied] = useState(false);
  const [splitting, setSplitting] = useState(false);
  const [resultMsg, setResultMsg] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const targetCount = lockedTargetShotIds.length;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!open || !startShotId) return;
    let cancelled = false;
    setResultMsg(null);
    void getDesktopClient()
      .buildGridKeyframePrompt({ projectId, episodeId, startShotId, layout, mode })
      .then((res) => {
        if (cancelled) return;
        setPrompt(res.prompt || "");
        setLockedTargetShotIds(res.targetShotIds);
        setTargetLabels(res.targetLabels ?? []);
        setSceneTitle(res.sceneTitle ?? "");
      });
    return () => {
      cancelled = true;
    };
  }, [open, projectId, episodeId, startShotId, layout, mode]);

  if (!open) return null;

  async function handleCopy() {
    if (!prompt) return;
    try {
      await navigator.clipboard.writeText(prompt);
      if (mountedRef.current) setCopied(true);
      showToast("已复制宫格首帧提示词，可直接粘贴到生图模型生成同画风宫格图", 3400);
    } catch {
      showToast("复制失败，请手动选中复制", 3000);
    }
  }

  async function handleImportAndSplit() {
    setSplitting(true);
    setResultMsg(null);
    try {
      const res = await getDesktopClient().splitGridImageAndAssign({
        projectId,
        episodeId,
        startShotId,
        layout,
        mode,
        targetShotIds: mode === "multi_shot" ? lockedTargetShotIds : undefined,
      });
      if (res.ok && res.workspace) {
        if (!reply.apply(res.workspace)) return;
        setResultMsg(res.message);
        showToast(res.message, 4200);
      } else {
        setResultMsg(res.message);
        showToast(res.message, 3800);
      }
    } finally {
      setSplitting(false);
    }
  }

  return (
    <ModalShell open={open} onClose={onClose} maxWidthClass="max-w-xl" ariaLabel="宫格首帧连出与自动切镜">
      <div data-testid="grid-keyframe-modal" className="flex flex-col max-h-[85vh]">
        <div className="px-5 py-3.5 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Scissors className="w-4 h-4 text-[var(--accent-primary-text)] shrink-0" />
            <div className="min-w-0">
              <h2 className="text-[14px] font-semibold text-[var(--text-primary)] truncate">
                宫格首帧连出与自动切镜（同场锁定 · 防串场防填错）
              </h2>
              <p className="text-[11px] text-[var(--text-muted)] truncate">
                起点镜头：{startShotLabel}
                {sceneTitle ? ` · 仅限本场「${sceneTitle}」` : ""}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md hover:bg-[var(--bg-hover)] text-[var(--text-muted)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 flex flex-col gap-3.5 overflow-y-auto">
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-[11px] text-[var(--text-secondary)] font-medium">宫格规格</span>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  data-testid="grid-layout-2x2"
                  onClick={() => setLayout("2x2")}
                  className={`h-8 px-2 rounded-lg border text-[11px] font-medium flex items-center justify-center gap-1 cursor-pointer ${
                    layout === "2x2"
                      ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)]"
                      : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
                  }`}
                >
                  <Grid2x2 className="w-3.5 h-3.5" />
                  <span>2×2（4格）</span>
                </button>
                <button
                  type="button"
                  data-testid="grid-layout-3x3"
                  onClick={() => setLayout("3x3")}
                  className={`h-8 px-2 rounded-lg border text-[11px] font-medium flex items-center justify-center gap-1 cursor-pointer ${
                    layout === "3x3"
                      ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)]"
                      : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
                  }`}
                >
                  <Grid3x3 className="w-3.5 h-3.5" />
                  <span>3×3（9格）</span>
                </button>
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="text-[11px] text-[var(--text-secondary)] font-medium">切分分配方式</span>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  data-testid="grid-mode-multi"
                  onClick={() => setMode("multi_shot")}
                  className={`h-8 px-2 rounded-lg border text-[11px] font-medium cursor-pointer ${
                    mode === "multi_shot"
                      ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)]"
                      : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
                  }`}
                >
                  连分同场 {targetCount} 镜
                </button>
                <button
                  type="button"
                  data-testid="grid-mode-single"
                  onClick={() => setMode("single_shot_candidates")}
                  className={`h-8 px-2 rounded-lg border text-[11px] font-medium cursor-pointer ${
                    mode === "single_shot_candidates"
                      ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary-border)] text-[var(--accent-primary-text)]"
                      : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
                  }`}
                >
                  本镜多构图候选
                </button>
              </div>
            </div>
          </div>

          {mode === "multi_shot" && targetLabels.length > 0 && (
            <div
              data-testid="grid-locked-targets"
              className="rounded-lg px-3 py-2 bg-[var(--bg-inset)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] flex flex-wrap items-center gap-1.5"
            >
              <span className="text-[var(--text-muted)] shrink-0">已锁定回填目标（调序不串位）：</span>
              {targetLabels.map((lbl, idx) => (
                <span
                  key={lockedTargetShotIds[idx] ?? idx}
                  className="px-1.5 py-0.5 rounded bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-primary)] tabular-nums"
                >
                  格{idx + 1}→{lbl}
                </span>
              ))}
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-[var(--text-secondary)] font-medium">
                宫格生图提示词（自动汇总目标镜头景别与画面）
              </span>
              <button
                type="button"
                data-testid="btn-copy-grid-prompt"
                onClick={() => void handleCopy()}
                className="btn-secondary h-7 px-2.5 text-[11px]"
              >
                {copied ? <Check className="w-3 h-3 text-[var(--accent-success-text)]" /> : <Copy className="w-3 h-3" />}
                <span>{copied ? "已复制" : "复制提示词"}</span>
              </button>
            </div>
            <textarea
              readOnly
              rows={4}
              data-testid="grid-prompt-textarea"
              value={prompt}
              className="input-field text-[11px] leading-relaxed resize-none select-all"
            />
          </div>

          {resultMsg && (
            <div
              data-testid="grid-split-result"
              className="rounded-lg px-3 py-2 bg-[var(--accent-success-soft)] border border-[var(--accent-success-border)] text-[12px] text-[var(--accent-success-ink)]"
            >
              {resultMsg}
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2">
          <span className="text-[11px] text-[var(--text-muted)]">
            由内置 FFmpeg 按像素无损等分裁剪，自动登记到镜头版本条
          </span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="btn-secondary h-8 px-3 text-[12px]">
              关闭
            </button>
            <button
              type="button"
              data-testid="btn-import-split-grid"
              disabled={splitting}
              onClick={() => void handleImportAndSplit()}
              className="btn-primary h-8 px-3.5 text-[12px] disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{splitting ? "正在无损切分…" : "导入宫格原图并自动切镜"}</span>
            </button>
          </div>
        </div>
      </div>
    </ModalShell>
  );
}
