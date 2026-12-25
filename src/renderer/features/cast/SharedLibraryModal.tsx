import { useCallback, useEffect, useRef, useState } from "react";
import { Download, FolderHeart, Loader2, Trash2, X } from "lucide-react";
import type { SharedLibraryAsset } from "@shared/types/v23-features";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { getAssetKindLabel } from "../../lib/human-labels";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

export function SharedLibraryModal(props: {
  open: boolean;
  projectId: string;
  onClose: () => void;
}) {
  const { open, projectId, onClose } = props;
  const current = useRef({ projectId, open }); current.current = { projectId, open };
  const showToast = useStudioStore((s) => s.showToast);
  const [items, setItems] = useState<SharedLibraryAsset[]>([]);
  const [filter, setFilter] = useState<"all" | "character" | "scene" | "prop">("all");
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<{ projectId: string; itemId: string; approvalId: string; preview: NonNullable<Awaited<ReturnType<ReturnType<typeof getDesktopClient>["previewSharedAssetImport"]>>["preview"]>; thumbnail: string | null } | null>(null);
  const [lastChange, setLastChange] = useState<string | null>(null);

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const res = await getDesktopClient().listSharedLibraryAssets();
      if (res.ok) setItems(res.items); else showToast(res.message || "读取共享库失败。");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void loadList();
  }, [open, loadList]);
  useEffect(() => { setPending(null); setLastChange(null); setNames({}); }, [projectId, open]);

  async function handlePreview(item: SharedLibraryAsset) {
    setBusyId(item.id);
    try {
      if (!(await flushPendingSaves())) throw new Error("请先完成作品保存。");
      const res = await getDesktopClient().previewSharedAssetImport({ projectId, sharedAssetId: item.id, targetName: names[item.id] ?? item.name });
      if (!current.current.open || current.current.projectId !== projectId) return;
      if (res.ok && res.approvalId && res.preview) setPending({ projectId, itemId: item.id, approvalId: res.approvalId, preview: res.preview, thumbnail: res.thumbnail ?? null }); else showToast(res.message);
    } catch (error) { showToast(error instanceof Error ? error.message : String(error)); }
    finally { setBusyId(null); }
  }

  async function handleImport() {
    if (!pending || pending.projectId !== projectId) return;
    setBusyId(pending.itemId);
    try {
      if (!(await flushPendingSaves())) throw new Error("请先完成作品保存。");
      const res = await getDesktopClient().importSharedAssetToProject({ projectId, sharedAssetId: pending.itemId, approvalId: pending.approvalId });
      if (res.ok && res.workspace) {
        if (useStudioStore.getState().workspace?.project.id === projectId) useStudioStore.getState().applyIncomingWorkspace(res.workspace);
        setPending(null); setLastChange(res.changeId ?? null);
        showToast(res.message);
      } else {
        showToast(res.message);
      }
    } catch (error) { showToast(error instanceof Error ? error.message : String(error)); } finally {
      setBusyId(null);
    }
  }

  async function handleUndo() {
    if (!lastChange) return; setBusyId("undo");
    try {
      const res = await getDesktopClient().undoSharedAssetImport({ projectId, changeId: lastChange });
      if (res.ok && res.workspace && useStudioStore.getState().workspace?.project.id === projectId) { useStudioStore.getState().applyIncomingWorkspace(res.workspace); setLastChange(null); }
      showToast(res.message);
    } catch (error) { showToast(error instanceof Error ? error.message : String(error)); } finally {
      setBusyId(null);
    }
  }

  const filtered = filter === "all" ? items : items.filter((i) => i.kind === filter);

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
              <span>跨作品共享资产库（系列剧 / 第二季一键复用）</span>
            </h2>
            <p className="text-[11px] text-[var(--text-muted)] mt-0.5">
              已有共享库可核对。共享库写入、移除和图片导入因目录并发安全保护暂不可用；纯文本设定可预览后新建，不覆盖同名资产，也不复制声音绑定。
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

        <div className="panel-scroll max-h-[430px] pr-1">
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
                        <span className="text-[11px] text-[var(--text-muted)]">{item.mediaRelPath ? "图片不可用，需核对" : "纯设定卡片"}</span>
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
                      {item.safetyMessage && <p className="text-[10px]">{item.safetyMessage}</p>}
                      <p className="text-[11px] text-[var(--text-secondary)] line-clamp-2 min-h-[28px]">
                        {item.description || "暂无外观描述"}
                      </p>
                      <div className="flex items-center gap-1.5 pt-1 mt-auto">
                        <input aria-label={`目标名称 ${item.name}`} value={names[item.id] ?? item.name} onChange={(event) => { setNames((old) => ({ ...old, [item.id]: event.target.value })); setPending(null); }} className="input-field min-w-0 w-24" />
                        <button
                          type="button"
                          data-testid={`btn-import-shared-${item.id}`}
                          disabled={busy}
                          onClick={() => void handlePreview(item)}
                          className="btn-primary h-7 flex-1 justify-center text-[11px]"
                        >
                          {busy ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Download className="w-3 h-3" />
                          )}
                          <span>核对引用</span>
                        </button>
                        <button
                          type="button"
                          aria-label="移出共享库"
                          disabled
                          title="共享库移除暂不可用：跨进程清单保护尚未完成"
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
        {pending && <div className="rounded border p-2" data-testid="shared-import-preview"><strong>导入前核对</strong>{pending.thumbnail && <img alt="待核对共享图片" src={pending.thumbnail} className="max-h-32" />}<p>{pending.preview.kind} · {pending.preview.name}</p><p>{pending.preview.description}</p><p>图片摘要：{pending.preview.imageSha256 ?? "无图片"}</p><p>{pending.preview.notice}</p>{pending.preview.blockedReason && <p role="alert">{pending.preview.blockedReason}</p>}<button type="button" disabled={busyId !== null || !pending.preview.canApply || pending.projectId !== projectId} onClick={() => void handleImport()}>确认新建设定</button><button type="button" onClick={() => setPending(null)}>取消</button></div>}
        {lastChange && <button type="button" disabled={busyId !== null} onClick={() => void handleUndo()}>撤销本次引用</button>}
      </div>
    </ModalShell>
  );
}
