import { captureWorkspaceReply } from "../../store/studio-session";
import { useCallback, useEffect, useState } from "react";
import { Download, FolderHeart, Loader2, RotateCcw, Trash2, X } from "lucide-react";
import type { SharedLibraryAsset } from "@shared/types/v23-features";
import type { V33SharedImportJournalItem } from "@shared/types/v33-safety-ipc";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { getAssetKindLabel } from "../../lib/human-labels";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

export function SharedLibraryModal(props: {
  open: boolean;
  projectId: string;
  onClose: () => void;
}) {
  const reply = captureWorkspaceReply();
  const { open, projectId, onClose } = props;
  const showToast = useStudioStore((s) => s.showToast);
  const [items, setItems] = useState<SharedLibraryAsset[]>([]);
  const [imports, setImports] = useState<V33SharedImportJournalItem[]>([]);
  const [filter, setFilter] = useState<"all" | "character" | "scene" | "prop">("all");
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const client = getDesktopClient();
      const [libRes, impRes] = await Promise.all([
        client.listSharedLibraryAssets(),
        client.v33ListSharedImports(projectId),
      ]);
      if (libRes.ok) setItems(libRes.items);
      else showToast(libRes.message || "读取共享库失败。");
      if (impRes.ok) setImports(impRes.items);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [projectId, showToast]);

  useEffect(() => {
    if (open) void loadList();
  }, [open, loadList]);

  async function handleImport(item: SharedLibraryAsset) {
    setBusyId(item.id);
    try {
      if (!(await flushPendingSaves())) throw new Error("请先完成作品保存。");
      const res = await getDesktopClient().v33ImportSharedAssetSafe({
        projectId,
        sharedAssetId: item.id,
        conflictPolicy: "rename",
      });
      if (res.ok && res.workspace) {
        if (useStudioStore.getState().workspace?.project.id === projectId) {
          if (!reply.apply(res.workspace)) return;
        }
        showToast(res.message);
        await loadList();
      } else {
        showToast(res.message);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  }

  async function handleUndoImport(entry: V33SharedImportJournalItem) {
    setBusyId(entry.id);
    try {
      if (!(await flushPendingSaves())) throw new Error("请先完成作品保存。");
      const res = await getDesktopClient().v33UndoSharedImport({
        projectId,
        importId: entry.id,
      });
      if (res.ok && res.workspace) {
        if (useStudioStore.getState().workspace?.project.id === projectId) {
          if (!reply.apply(res.workspace)) return;
        }
        showToast(res.message);
        await loadList();
      } else {
        showToast(res.message);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(item: SharedLibraryAsset) {
    setBusyId(item.id);
    try {
      const res = await getDesktopClient().deleteSharedLibraryAsset(item.id);
      showToast(res.message);
      if (res.ok) await loadList();
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  }

  const filtered = filter === "all" ? items : items.filter((i) => i.kind === filter);
  const appliedImports = imports.filter(
    (entry) => entry.origin === "desktop" && entry.status === "applied" && entry.assetAction !== "unchanged",
  );

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="跨作品共享资产库"
      maxWidthClass="max-w-[780px]"
      className="p-5 flex flex-col gap-4 max-h-[82vh]"
    >
      <div data-testid="shared-library-modal" className="flex flex-col gap-3.5 min-h-0">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)] flex items-center gap-2">
              <FolderHeart className="w-4 h-4 text-[var(--accent-primary-text)]" />
              <span>跨作品共享资产库（系列剧 / 第二季安全复用）</span>
            </h2>
            <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
              导入时校验图片，同名素材自动改名。撤销只移除作品内新建的素材，保留磁盘文件。
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="aivora-pressable p-1 rounded-lg hover:bg-[var(--bg-hover)] text-[var(--text-secondary)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {(
            [
              ["all", `全部 (${items.length})`],
              ["character", "角色"],
              ["scene", "场景"],
              ["prop", "道具"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilter(id)}
              className={`h-7 px-2.5 rounded-md text-[11px] border cursor-pointer ${
                filter === id
                  ? "bg-[var(--accent-primary-soft)] border-[var(--accent-primary)] text-[var(--text-primary)] font-medium"
                  : "bg-[var(--bg-inset)] border-[var(--border-subtle)] text-[var(--text-secondary)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="panel-scroll max-h-[380px] pr-1">
          {loading ? (
            <div className="py-12 flex items-center justify-center gap-2 text-[12px] text-[var(--text-muted)]">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>正在读取工作区共享资产库…</span>
            </div>
          ) : filtered.length === 0 ? (
            <div
              data-testid="shared-library-empty"
              className="py-12 rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-inset)] text-center text-[12px] text-[var(--text-muted)]"
            >
              共享库暂无资产。选中任意角色/场景/道具后，点右侧「沉淀到共享库」即可跨作品复用。
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {filtered.map((item) => {
                const busy = busyId === item.id;
                return (
                  <div
                    key={item.id}
                    data-testid={`shared-asset-card-${item.id}`}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] overflow-hidden flex flex-col"
                  >
                    <div className="aspect-video bg-[var(--bg-canvas)] relative overflow-hidden flex items-center justify-center">
                      {item.previewDataUrl ? (
                        <img
                          src={item.previewDataUrl}
                          alt={item.name}
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <span className="text-[11px] text-[var(--text-muted)]">
                          {item.mediaRelPath ? "图片校验未通过，需核对" : "纯设定卡片"}
                        </span>
                      )}
                      <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/70 text-[10px] text-white">
                        {getAssetKindLabel(item.kind)}
                      </span>
                    </div>
                    <div className="p-2.5 flex flex-col gap-1.5 flex-1">
                      <div className="text-[12px] font-semibold text-[var(--text-primary)] truncate">
                        {item.name}
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)] truncate">
                        来源：{item.sourceProjectName}
                      </div>
                      <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2 min-h-[28px]">
                        {item.description || "暂无外观描述"}
                      </p>
                      <div className="flex items-center gap-1.5 pt-1 mt-auto">
                        <button
                          type="button"
                          data-testid={`btn-import-shared-${item.id}`}
                          disabled={busy}
                          onClick={() => void handleImport(item)}
                          className="btn-primary h-7 flex-1 justify-center text-[11px]"
                        >
                          {busy ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Download className="w-3 h-3" />
                          )}
                          <span>安全引用到本作品</span>
                        </button>
                        <button
                          type="button"
                          aria-label="移出共享库"
                          disabled={busy}
                          onClick={() => void handleDelete(item)}
                          className="h-7 w-7 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:text-[var(--accent-danger-text)] text-[var(--text-muted)] flex items-center justify-center cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {appliedImports.length > 0 && (
          <div
            data-testid="shared-library-import-history"
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2.5 flex flex-col gap-1.5"
          >
            <div className="text-[11px] font-medium text-[var(--text-secondary)]">
              本作品最近导入记录（撤销时保留磁盘文件）
            </div>
            <div className="max-h-24 overflow-auto flex flex-col gap-1">
              {appliedImports.slice(0, 6).map((entry) => (
                <div
                  key={entry.id}
                  className="flex items-center justify-between gap-2 text-[10px] text-[var(--text-secondary)]"
                >
                  <span className="truncate">
                    {entry.message || entry.sharedAssetId}
                    {entry.destRelPath ? ` · ${entry.destRelPath}` : ""}
                    {entry.sourceSha256 ? ` (${entry.sourceSha256.slice(0, 8)})` : ""}
                  </span>
                  <button
                    type="button"
                    data-testid={`btn-undo-shared-import-${entry.id}`}
                    disabled={busyId === entry.id}
                    onClick={() => void handleUndoImport(entry)}
                    className="btn-secondary h-6 px-2 text-[10px] shrink-0"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>撤销导入</span>
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </ModalShell>
  );
}
