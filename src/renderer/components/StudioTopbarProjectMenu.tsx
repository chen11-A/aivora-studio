import { useEffect, useRef, useState } from "react";
import { Archive, MoreHorizontal, Trash2 } from "lucide-react";
import type { AssetCleanupCandidate } from "../../shared/ipc-contract";
import type { V33CleanupCandidate } from "../../shared/types/v33-safety-ipc";
import { useAnimatedPresence, useEscapeLayer } from "./ui/OverlayShell";
import { QuarantinedAssetsPanel } from "./QuarantinedAssetsPanel";
import { ArchiveRelinkPanel } from "./ArchiveRelinkPanel";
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
  const showToast = useStudioStore((s) => s.showToast);
  const projectId = props.projectId ?? storeProjectId;

  const [menuOpen, setMenuOpen] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [cleanCandidates, setCleanCandidates] = useState<V33CleanupCandidate[]>([]);
  const [cleanPreviewMessage, setCleanPreviewMessage] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [executingClean, setExecutingClean] = useState(false);
  const currentProjectId = useRef(projectId);
  currentProjectId.current = projectId;
  const [confirmCleanArmed, setConfirmCleanArmed] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuPresence = useAnimatedPresence(menuOpen);

  useEffect(() => {
    if (!menuOpen || hasActiveGeneration) setConfirmCleanArmed(false);
  }, [menuOpen, hasActiveGeneration]);
  useEffect(() => {
    setConfirmCleanArmed(false);
    setCleanCandidates([]);
  }, [projectId]);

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

  async function handleExecuteSafeCleanup() {
    if (executingClean || cleanCandidates.length === 0) return;
    const client = getDesktopClient();
    setExecutingClean(true);
    try {
      if (typeof client.v33ExecuteCleanup === "function" && projectId) {
        const res = await client.v33ExecuteCleanup(projectId, cleanCandidates);
        showToast(res.message);
        setConfirmCleanArmed(false);
        setMenuOpen(false);
      } else {
        setConfirmCleanArmed(false);
        setMenuOpen(false);
        onCleanAssets(cleanCandidates);
      }
    } catch (error: unknown) {
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setExecutingClean(false);
    }
  }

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
          className="aivora-popover absolute right-0 top-9 z-40 w-64 rounded-xl p-1.5 flex flex-col gap-0.5 text-[12px]"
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
                  安全清理预览（{cleanCandidates.length} 项）
                </div>
                <div className="text-[10px] text-[var(--accent-amber-ink)] opacity-90 leading-snug">
                  先原子移入项目隔离区再复核身份与新引用，任一不符立即回滚；隔离素材可随时无损恢复。
                </div>
                <div className="max-h-48 overflow-auto break-all text-[10px]" data-testid="clean-assets-preview">
                  <div>{cleanPreviewMessage}</div>
                  {cleanCandidates.map((candidate) => (
                    <div key={candidate.relPath}>
                      {candidate.relPath}（{candidate.kind === "asset" ? "隔离" : "清缓存"} · {candidate.size} B ·{" "}
                      {candidate.sha256.slice(0, 8)}）
                    </div>
                  ))}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="confirm-clean-assets-btn"
                    disabled={previewLoading || executingClean || cleanCandidates.length === 0}
                    onClick={() => void handleExecuteSafeCleanup()}
                    className="aivora-pressable flex-1 h-7 rounded-md bg-[var(--accent-danger)] hover:bg-[var(--accent-danger-hover)] disabled:opacity-50 text-white text-[11px] font-semibold cursor-pointer"
                  >
                    {executingClean ? "执行中…" : "确认安全清理"}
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
                  setCleanPreviewMessage("正在校验引用与文件身份…");
                  setPreviewLoading(true);
                  setConfirmCleanArmed(true);
                  void getDesktopClient()
                    .v33PreviewCleanup(projectId)
                    .then((preview) => {
                      if (currentProjectId.current !== projectId) return;
                      setCleanCandidates(preview.candidates);
                      setCleanPreviewMessage(preview.message);
                    })
                    .catch((error: unknown) => {
                      if (currentProjectId.current === projectId) {
                        setCleanPreviewMessage(error instanceof Error ? error.message : String(error));
                      }
                    })
                    .finally(() => {
                      if (currentProjectId.current === projectId) setPreviewLoading(false);
                    });
                }}
                className="aivora-pressable w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                <div className="min-w-0">
                  <div className="font-medium">安全清理未用素材/缓存</div>
                  <div className="text-[10px] text-[var(--text-muted)]">先移后核、不符回滚，隔离区可恢复</div>
                </div>
              </button>
            ))}
          {!hasActiveGeneration && projectId && <ArchiveRelinkPanel key={projectId} projectId={projectId} />}
          {!hasActiveGeneration &&
            projectId &&
            (restoreOpen ? (
              <QuarantinedAssetsPanel projectId={projectId} onClose={() => setRestoreOpen(false)} />
            ) : (
              <button
                type="button"
                role="menuitem"
                data-testid="open-quarantine-restore-btn"
                className="btn-secondary text-[11px] justify-start px-2.5 py-1.5"
                onClick={() => setRestoreOpen(true)}
              >
                查看隔离台账与恢复素材
              </button>
            ))}
        </div>
      )}
    </div>
  );
}
