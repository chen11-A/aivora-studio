import { useCallback, useEffect, useState } from "react";
import { getDesktopClient } from "../lib/desktop-client";

type Item = { batch: string; name: string; sha256: string; conflicts: boolean };

export function QuarantinedAssetsPanel({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const itemKey = (item: Item) => `${item.batch}/${item.name}:${item.sha256}`;

  const load = useCallback(async () => {
    try {
      const result = await getDesktopClient().listQuarantinedAssets(projectId);
      setItems(result);
      setSelectedKeys(new Set(result.filter((i) => !i.conflicts).map(itemKey)));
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
      .filter((item) => selectedKeys.has(itemKey(item)))
      .map(({ batch, name, sha256 }) => ({ batch, name, sha256 }));
    if (chosen.length === 0) {
      setMessage("请先勾选要恢复的隔离素材。");
      return;
    }
    setBusy(true);
    try {
      const res = await getDesktopClient().restoreQuarantinedAssets(projectId, chosen);
      setMessage(`已恢复 ${res.restored} 个文件${res.skipped > 0 ? `，跳过 ${res.skipped} 个（存在冲突或摘要变更）` : ""}。`);
      await load();
    } catch (error: unknown) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="p-2 border border-[var(--border-subtle)] rounded-lg flex flex-col gap-1.5" data-testid="quarantine-restore-panel">
      <div className="font-medium text-[11px]">恢复隔离素材</div>
      <p className="text-[10px] text-[var(--text-muted)]">仅恢复不存在同名冲突且 SHA-256 一致的文件，绝不覆盖现有素材。</p>
      <ul className="max-h-48 overflow-auto break-all flex flex-col gap-1 text-[10px]">
        {items?.map((item) => {
          const key = itemKey(item);
          return (
            <li key={key}>
              <label className="flex items-start gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={selectedKeys.has(key)}
                  disabled={item.conflicts || busy}
                  onChange={(e) => {
                    setSelectedKeys((prev) => {
                      const next = new Set(prev);
                      if (e.target.checked) next.add(key);
                      else next.delete(key);
                      return next;
                    });
                  }}
                />
                <span>
                  {item.name}（批次 {item.batch}）{item.conflicts ? " — 同名冲突（跳过）" : ""}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {items?.length === 0 && <p className="text-[10px] text-[var(--text-muted)]">没有隔离素材。</p>}
      {message && <p role="status" className="text-[10px] text-[var(--text-secondary)]">{message}</p>}
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className="btn-primary h-7 px-2.5 text-[11px] flex-1 justify-center"
          disabled={busy || !items || selectedKeys.size === 0}
          onClick={() => void handleRestore()}
        >
          {busy ? "恢复中…" : "恢复所选"}
        </button>
        <button type="button" className="btn-secondary h-7 px-2.5 text-[11px]" onClick={onClose}>关闭</button>
      </div>
    </div>
  );
}
