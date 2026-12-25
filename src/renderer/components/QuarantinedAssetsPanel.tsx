import { useCallback, useEffect, useState } from "react";
import type {
  V33QuarantineJournalItem,
  V33QuarantinePurgePreview,
} from "@shared/types/v33-safety-ipc";
import { getDesktopClient } from "../lib/desktop-client";

export function QuarantinedAssetsPanel({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [items, setItems] = useState<V33QuarantineJournalItem[] | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [purgePreview, setPurgePreview] = useState<V33QuarantinePurgePreview | null>(null);
  const [purgeConfirmChecked, setPurgeConfirmChecked] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await getDesktopClient().v33ListQuarantineJournal(projectId);
      if (!res.ok) {
        setMessage(res.message || "读取隔离清单失败。");
        setItems([]);
        return;
      }
      setItems(res.items);
      setSelectedIds(new Set(res.items.filter((i) => i.integrityOk).map((i) => i.id)));
      setPurgePreview(null);
      setPurgeConfirmChecked(false);
    } catch (error: unknown) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleRestore() {
    if (!items || busy) return;
    const chosen = items
      .filter((item) => selectedIds.has(item.id) && item.integrityOk)
      .map((item) => ({
        id: item.id,
        batch: item.batchId,
        name: item.name,
        sha256: item.sha256,
      }));
    if (chosen.length === 0) {
      setMessage("请先勾选要恢复的隔离素材。");
      return;
    }
    setBusy(true);
    try {
      const res = await getDesktopClient().v33RestoreQuarantineEntries({
        projectId,
        selected: chosen,
        conflictPolicy: "rename",
      });
      setMessage(res.message);
      await load();
    } catch (error: unknown) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function handlePreviewPurge() {
    if (busy) return;
    setBusy(true);
    setPurgeConfirmChecked(false);
    try {
      const preview = await getDesktopClient().v33PreviewPurgeQuarantine({ projectId });
      setPurgePreview(preview);
      setMessage(preview.message);
    } catch (error: unknown) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmPurge() {
    if (busy || !purgePreview || !purgeConfirmChecked || purgePreview.eligible.length === 0) return;
    setBusy(true);
    try {
      const res = await getDesktopClient().v33PurgeQuarantineEntries({
        projectId,
        entryIds: purgePreview.eligible.map((item) => item.id),
        confirmationToken: purgePreview.confirmationToken,
        confirmPermanentDelete: true,
        retentionDays: purgePreview.retentionDays,
      });
      setMessage(res.message);
      await load();
    } catch (error: unknown) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="p-2 border border-[var(--border-subtle)] rounded-lg flex flex-col gap-1.5"
      data-testid="quarantine-restore-panel"
    >
      <div className="font-medium text-[11px]">恢复隔离素材（隔离台账）</div>
      <p className="text-[10px] text-[var(--text-muted)]">
        原路径为空直接移回，原路径已存在时自动改名为 name (restored N).ext，绝不覆盖并复核 SHA-256。
      </p>
      <ul className="max-h-48 overflow-auto break-all flex flex-col gap-1 text-[10px]">
        {items?.map((item) => {
          const checked = selectedIds.has(item.id);
          return (
            <li key={item.id} className="rounded bg-[var(--bg-inset)] p-1.5 flex flex-col gap-0.5">
              <label className="flex items-start gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!item.integrityOk || busy}
                  onChange={(e) => {
                    setSelectedIds((prev) => {
                      const next = new Set(prev);
                      if (e.target.checked) next.add(item.id);
                      else next.delete(item.id);
                      return next;
                    });
                  }}
                />
                <span className="min-w-0">
                  <span className="font-medium">{item.name}</span>
                  {" "}
                  <span className="text-[var(--text-muted)]">
                    （{item.size} B · {item.sha256.slice(0, 8)}）
                  </span>
                  {item.status === "manual_review" && (
                    <span className="ml-1 text-[var(--accent-amber-ink)]">[需人工处理]</span>
                  )}
                  {item.conflicts && (
                    <span className="ml-1 text-[var(--accent-primary-text)]">
                      [原路径已存在 → 自动改名恢复]
                    </span>
                  )}
                  {!item.integrityOk && (
                    <span className="ml-1 text-[var(--accent-danger-text)]">[摘要不符/缺失]</span>
                  )}
                </span>
              </label>
              {item.reason && (
                <div className="text-[9px] text-[var(--text-muted)] pl-4">{item.reason}</div>
              )}
            </li>
          );
        })}
      </ul>
      {items?.length === 0 && <p className="text-[10px] text-[var(--text-muted)]">没有隔离素材。</p>}

      {purgePreview && (
        <div
          data-testid="quarantine-purge-confirm-box"
          className="rounded border border-[var(--accent-amber-border)] bg-[var(--accent-amber-soft)] p-1.5 flex flex-col gap-1 text-[10px]"
        >
          <div className="font-medium text-[var(--accent-amber-ink)]">
            永久删除二次确认（保留期 {purgePreview.retentionDays} 天 · 可删 {purgePreview.eligible.length} 项）
          </div>
          {purgePreview.eligible.length > 0 ? (
            <>
              <label className="flex items-start gap-1.5 cursor-pointer text-[var(--accent-amber-ink)]">
                <input
                  type="checkbox"
                  data-testid="quarantine-purge-checkbox"
                  checked={purgeConfirmChecked}
                  disabled={busy}
                  onChange={(e) => setPurgeConfirmChecked(e.target.checked)}
                />
                <span>我已核对清单，确认永久删除这 {purgePreview.eligible.length} 项过期未引用文件（不可恢复）</span>
              </label>
              <button
                type="button"
                data-testid="quarantine-purge-confirm-btn"
                disabled={busy || !purgeConfirmChecked}
                onClick={() => void handleConfirmPurge()}
                className="h-6 px-2 rounded bg-[var(--accent-danger)] text-white text-[10px] font-semibold disabled:opacity-50 cursor-pointer"
              >
                二次确认永久删除
              </button>
            </>
          ) : (
            <div className="text-[var(--accent-amber-ink)] opacity-90">
              所有隔离项均未满保留期或仍受保护，无需永久删除。
            </div>
          )}
        </div>
      )}

      {message && (
        <p role="status" className="text-[10px] text-[var(--text-secondary)]">
          {message}
        </p>
      )}
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          data-testid="quarantine-restore-btn"
          className="btn-primary h-7 px-2.5 text-[11px] flex-1 justify-center"
          disabled={busy || !items || selectedIds.size === 0}
          onClick={() => void handleRestore()}
        >
          {busy ? "处理中…" : "安全恢复所选"}
        </button>
        <button
          type="button"
          data-testid="quarantine-preview-purge-btn"
          className="btn-secondary h-7 px-2 text-[10px]"
          disabled={busy || !items || items.length === 0}
          onClick={() => void handlePreviewPurge()}
          title="仅允许永久删除超过保留期且未被引用的隔离项，需二次确认"
        >
          清理过期
        </button>
        <button type="button" className="btn-secondary h-7 px-2 text-[11px]" onClick={onClose}>
          关闭
        </button>
      </div>
    </div>
  );
}
