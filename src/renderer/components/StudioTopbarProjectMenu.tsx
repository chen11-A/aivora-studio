import { useEffect, useRef, useState } from "react";
import { Archive, MoreHorizontal, Trash2 } from "lucide-react";
import { useAnimatedPresence, useEscapeLayer } from "./ui/OverlayShell";
import { QuarantinedAssetsPanel } from "./QuarantinedAssetsPanel";
import type { AssetCleanupCandidate } from "../../shared/ipc-contract";
import { getDesktopClient } from "../lib/desktop-client";
import { VisualSpecPanel } from "./VisualSpecPanel";
import { StoryFactsPanel } from "./StoryFactsPanel";

export function StudioTopbarProjectMenu(props: {
  hasActiveGeneration: boolean;
  onExportArchive: () => void;
  onCleanAssets: (approved: AssetCleanupCandidate[]) => void;
  projectId: string;
}) {
  const { hasActiveGeneration, onExportArchive, projectId } = props;
  const [menuOpen, setMenuOpen] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [visualOpen, setVisualOpen] = useState(false);
  const [factsOpen, setFactsOpen] = useState(false);
  const [cleanCandidates, setCleanCandidates] = useState<AssetCleanupCandidate[]>([]);
  const [cleanPreviewMessage, setCleanPreviewMessage] = useState("");
  const currentProjectId = useRef(projectId);
  currentProjectId.current = projectId;
  const [confirmCleanArmed, setConfirmCleanArmed] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuPresence = useAnimatedPresence(menuOpen);

  useEffect(() => {
    if (!menuOpen || hasActiveGeneration) setConfirmCleanArmed(false);
  }, [menuOpen, hasActiveGeneration]);
  useEffect(() => { setConfirmCleanArmed(false); setCleanCandidates([]); }, [projectId]);

  useEscapeLayer(menuOpen, () => {
    if (visualOpen || factsOpen) return;
    if (confirmCleanArmed) setConfirmCleanArmed(false);
    else setMenuOpen(false);
  });

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!visualOpen && !factsOpen && menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [menuOpen, visualOpen, factsOpen]);

  return (
    <div ref={menuRef} className="relative">
      <button
        type="button"
        className="btn-secondary px-2"
        data-testid="open-project-menu"
        aria-expanded={menuOpen}
        onClick={() => { if (!visualOpen) setMenuOpen((v) => !v); }}
        title="备份工程与缓存清理"
      >
        <MoreHorizontal className="w-4 h-4 shrink-0 text-[var(--text-secondary)]" />
      </button>
      {menuPresence.rendered && (
        <div
          role="menu"
          data-state={menuPresence.state}
          className="aivora-popover absolute right-0 top-9 z-40 w-52 rounded-xl p-1.5 flex flex-col gap-0.5 text-[12px]"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              onExportArchive();
            }}
            className="aivora-pressable w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
          >
            <Archive className="w-3.5 h-3.5 text-[var(--accent-primary-text)] shrink-0" />
            <div className="min-w-0">
              <div className="font-medium">导出工程备份包</div>
              <div className="text-[10px] text-[var(--text-muted)]">打包脚本、设定与全部素材</div>
            </div>
          </button>
          {!hasActiveGeneration &&
            (confirmCleanArmed ? (
              <div
                data-testid="confirm-clean-assets-box"
                className="aivora-attention-in rounded-lg bg-[var(--accent-amber-soft)] border border-[var(--accent-amber-border)] p-2.5 flex flex-col gap-2"
              >
                <div className="text-[11px] font-medium text-[var(--accent-amber-ink)]">
                  核对待清理文件清单
                </div>
                <div className="text-[10px] text-[var(--accent-amber-ink)] opacity-90 leading-snug">
                  未引用素材将移入隔离区可恢复，仅处理下方核对后未变化的文件。
                </div>
                <div className="max-h-48 overflow-auto break-all" data-testid="clean-assets-preview">
                  {cleanPreviewMessage}
                  {cleanCandidates.map((candidate) => <div key={candidate.path}>{candidate.path}（{candidate.kind === "asset" ? "隔离" : "清理缓存"}，{candidate.size} 字节）</div>)}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="confirm-clean-assets-btn"
                    disabled={cleanCandidates.length === 0}
                    onClick={() => {
                      const snapshot = [...cleanCandidates];
                      setConfirmCleanArmed(false);
                      setMenuOpen(false);
                      props.onCleanAssets(snapshot);
                    }}
                    className="aivora-pressable flex-1 h-7 rounded-md bg-[var(--accent-danger)] hover:bg-[var(--accent-danger-hover)] text-white text-[11px] font-semibold cursor-pointer disabled:opacity-40"
                  >
                    确认清理
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmCleanArmed(false)}
                    className="btn-secondary h-7 px-2.5 text-[11px]"
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                role="menuitem"
                data-testid="clean-assets-trigger"
                onClick={() => {
                  setCleanCandidates([]);
                  setCleanPreviewMessage("正在检查文件…");
                  setConfirmCleanArmed(true);
                  void getDesktopClient().previewAssetCleanup(projectId).then((preview) => {
                    if (currentProjectId.current !== projectId) return;
                    setCleanCandidates(preview.candidates);
                    setCleanPreviewMessage(preview.message);
                  }).catch((error: unknown) => { if (currentProjectId.current === projectId) setCleanPreviewMessage(String(error)); });
                }}
                className="aivora-pressable w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                <div className="min-w-0">
                  <div className="font-medium">清理未用缓存文件</div>
                  <div className="text-[10px] text-[var(--text-muted)]">预览核对后隔离孤儿文件</div>
                </div>
              </button>
            ))}
          {!hasActiveGeneration && (restoreOpen ? <QuarantinedAssetsPanel projectId={projectId} onClose={() => setRestoreOpen(false)} /> : (
            <button type="button" role="menuitem" className="btn-secondary" onClick={() => setRestoreOpen(true)}>预览并恢复隔离素材</button>
          ))}
          <button type="button" role="menuitem" className="btn-secondary" onClick={() => setVisualOpen(true)}>视觉规范与版本</button>
          {visualOpen && <VisualSpecPanel onClose={() => setVisualOpen(false)} />}
          <button type="button" role="menuitem" className="btn-secondary" onClick={() => setFactsOpen(true)}>作品事实与连戏</button>
          {factsOpen && <StoryFactsPanel onClose={() => setFactsOpen(false)} />}
        </div>
      )}
    </div>
  );
}
