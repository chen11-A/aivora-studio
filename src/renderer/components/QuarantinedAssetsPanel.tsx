import { useEffect, useState } from "react";
import { getDesktopClient } from "../lib/desktop-client";

type Item = { batch: string; name: string; sha256: string; conflicts: boolean };

export function QuarantinedAssetsPanel({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let active = true;
    void getDesktopClient().listQuarantinedAssets(projectId).then((result) => { if (active) setItems(result); })
      .catch((error: unknown) => { if (active) setMessage(String(error)); });
    return () => { active = false; };
  }, [projectId]);
  return (
    <div className="p-2 border border-[var(--border-subtle)] rounded-lg" data-testid="quarantine-restore-panel">
      <div className="font-medium">恢复隔离素材</div>
      <p>恢复暂不可执行：当前无法原子核对来源身份。以下列表仅供预览，不会修改文件。</p>
      <ul className="max-h-48 overflow-auto break-all">
        {items?.map((item) => <li key={`${item.batch}/${item.name}`}>{item.name}（批次 {item.batch}）{item.conflicts ? " — 同名冲突" : ""}</li>)}
      </ul>
      {items?.length === 0 && <p>没有隔离素材。</p>}
      {message && <p role="status">{message}</p>}
      <button type="button" className="btn-secondary" disabled>恢复暂不可用</button>
      <button type="button" className="btn-secondary" onClick={onClose}>关闭</button>
    </div>
  );
}
