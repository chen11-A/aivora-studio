import { useEffect, useRef, useState } from "react";
import { Archive, MoreHorizontal, Trash2 } from "lucide-react";
import { useAnimatedPresence, useEscapeLayer } from "./ui/OverlayShell";

export function StudioTopbarProjectMenu(props: {
  hasActiveGeneration: boolean;
  onExportArchive: () => void;
  onCleanAssets: () => void;
}) {
  const { hasActiveGeneration, onExportArchive, onCleanAssets } = props;
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmCleanArmed, setConfirmCleanArmed] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuPresence = useAnimatedPresence(menuOpen);

  useEffect(() => {
    if (!menuOpen || hasActiveGeneration) setConfirmCleanArmed(false);
  }, [menuOpen, hasActiveGeneration]);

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
                  确认清理未用缓存文件？
                </div>
                <div className="text-[10px] text-[var(--accent-amber-ink)] opacity-90 leading-snug">
                  仅删除无镜头与候选引用的孤儿缓存，绝不删历史版本与待试听配乐。
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="confirm-clean-assets-btn"
                    onClick={() => {
                      setConfirmCleanArmed(false);
                      setMenuOpen(false);
                      onCleanAssets();
                    }}
                    className="aivora-pressable flex-1 h-7 rounded-md bg-[var(--accent-danger)] hover:bg-[var(--accent-danger-hover)] text-white text-[11px] font-semibold cursor-pointer"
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
                onClick={() => setConfirmCleanArmed(true)}
                className="aivora-pressable w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5 text-[var(--text-secondary)] shrink-0" />
                <div className="min-w-0">
                  <div className="font-medium">清理未用缓存文件</div>
                  <div className="text-[10px] text-[var(--text-muted)]">绝不删除任何历史版本</div>
                </div>
              </button>
            ))}
        </div>
      )}
    </div>
  );
}
