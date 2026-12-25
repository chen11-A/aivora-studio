import { useEffect, useRef, useState } from "react";
import { Archive, MoreHorizontal, Trash2 } from "lucide-react";
import { useAnimatedPresence, useEscapeLayer } from "./ui/OverlayShell";
import { QuarantinedAssetsPanel } from "./QuarantinedAssetsPanel";
import type { AssetCleanupCandidate } from "../../shared/ipc-contract";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";

export function StudioTopbarProjectMenu(props: {
  hasActiveGeneration: boolean;
  onExportArchive: () => void;
  onCleanAssets: (approved?: AssetCleanupCandidate[]) => void;
  projectId?: string;
}) {
  const { hasActiveGeneration, onExportArchive, onCleanAssets } = props;
  const storeProjectId = useStudioStore((s) => s.workspace?.project.id ?? "");
  const projectId = props.projectId ?? storeProjectId;

  const [menuOpen, setMenuOpen] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [cleanCandidates, setCleanCandidates] = useState<AssetCleanupCandidate[]>([]);
  const [cleanPreviewMessage, setCleanPreviewMessage] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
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
    if (confirmCleanArmed) setConfirmCleanArmed(false);
    else setMenuOpen(false);
  });

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [menuOpen]);

  return (
    <div ref={menuRef} className="relative">
      <button
        type="button"
        className="btn-secondary px-2"
        data-testid="open-project-menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((v) => !v)}
        title="备份工程与缓存清理"
      >
        <MoreHorizontal className="w-4 h-4 shrink-0 text-[var(--text-secondary)]" />
      </button>
      {menuPresence.rendered && (
        <div
          role="menu"
          data-state={menuPresence.state}
          className="aivora-popover absolute right-0 top-9 z-40 w-56 rounded-xl p-1.5 flex flex-col gap-0.5 text-[12px]"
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
                  清理预览（{cleanCandidates.length} 项）
                </div>
                <div className="text-[10px] text-[var(--accent-amber-ink)] opacity-90 leading-snug">
                  未引用素材将先移入隔离区（可恢复），临时预览缓存将安全删除。
                </div>
                <div className="max-h-48 overflow-auto break-all text-[10px]" data-testid="clean-assets-preview">
                  {cleanPreviewMessage}
                  {cleanCandidates.map((candidate) => (
                    <div key={candidate.path}>
                      {candidate.path}（{candidate.kind === "asset" ? "隔离" : "清理缓存"}，{candidate.size} 字节）
                    </div>
                  ))}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="confirm-clean-assets-btn"
                    disabled={previewLoading || cleanCandidates.length === 0}
                    onClick={() => {
                      setConfirmCleanArmed(false);
                      setMenuOpen(false);
                      onCleanAssets(cleanCandidates);
                    }}
                    className="aivora-pressable flex-1 h-7 rounded-md bg-[var(--accent-danger)] hover:bg-[var(--accent-danger-hover)] disabled:opacity-50 text-white text-[11px] font-semibold cursor-pointer"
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
                  setPreviewLoading(true);
                  setConfirmCleanArmed(true);
                  void getDesktopClient().previewAssetCleanup(projectId).then((preview) => {
                    if (currentProjectId.current !== projectId) return;
                    setCleanCandidates(preview.candidates);
                    setCleanPreviewMessage(preview.message);
                  }).catch((error: unknown) => {
                    if (currentProjectId.current === projectId) {
                      setCleanPreviewMessage(error instanceof Error ? error.message : String(error));
                    }
                  }).finally(() => {
                    if (currentProjectId.current === projectId) setPreviewLoading(false);
                  });
                }}
                className="aivora-pressable w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                <div className="min-w-0">
                  <div className="font-medium">清理未用缓存文件</div>
                  <div className="text-[10px] text-[var(--text-muted)]">先预览清单，未用素材可隔离恢复</div>
                </div>
              </button>
            ))}
          {!hasActiveGeneration && projectId && (restoreOpen ? (
            <QuarantinedAssetsPanel projectId={projectId} onClose={() => setRestoreOpen(false)} />
          ) : (
            <button
              type="button"
              role="menuitem"
              className="btn-secondary text-[11px] justify-start px-2.5 py-1.5"
              onClick={() => setRestoreOpen(true)}
            >
              预览并恢复隔离素材
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
