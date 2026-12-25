import { useEffect, useState } from "react";
import { getDesktopClient } from "../lib/desktop-client";

type Item = { batch: string; name: string; sha256: string; conflicts: boolean };

export function QuarantinedAssetsPanel({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [message, setMessage] = useState("");
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    let active = true;
    void getDesktopClient().listQuarantinedAssets(projectId).then((result) => { if (active) setItems(result); })
      .catch((error: unknown) => { if (active) setMessage(String(error)); });
    return () => { active = false; };
  }, [projectId]);

  const handleRestore = async () => {
    if (!items || items.length === 0 || restoring) return;
    setRestoring(true);
    try {
      const res = await getDesktopClient().restoreQuarantinedAssets(projectId, items);
      setMessage(`已恢复 ${res.restored} 项，跳过 ${res.skipped} 项`);
    } catch (error: unknown) {
      setMessage(String(error));
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="p-2 border border-[var(--border-subtle)] rounded-lg" data-testid="quarantine-restore-panel">
      <div className="font-medium">恢复隔离素材</div>
      <p>仅恢复未变化且无同名冲突的隔离文件，绝不覆盖现有素材。</p>
      <ul className="max-h-48 overflow-auto break-all">
        {items?.map((item) => <li key={`${item.batch}/${item.name}`}>{item.name}（批次 {item.batch}）{item.conflicts ? " — 同名冲突" : ""}</li>)}
      </ul>
      {items?.length === 0 && <p>没有隔离素材。</p>}
      {message && <p role="status">{message}</p>}
      <div className="flex items-center gap-1.5 mt-1.5">
        <button
          type="button"
          className="btn-secondary"
          disabled={restoring || !items || items.length === 0}
          onClick={() => void handleRestore()}
        >
          恢复列表中的文件
        </button>
        <button type="button" className="btn-secondary" onClick={onClose}>关闭</button>
      </div>
    </div>
  );
}
