import { useRef, useState } from "react";
import type { ArchiveRelink, ArchiveRelinkResult } from "@shared/types/archive-relink";
import { getDesktopClient } from "../lib/desktop-client";
import { captureWorkspaceReply } from "../store/studio-session";
import { flushPendingSaves, useStudioStore } from "../store/useStudioStore";

const labels = { missing: "缺失", mismatch: "摘要不符", unreadable: "记录不可读", unverified: "缺少核验依据" };
export function ArchiveRelinkPanel({ projectId }: { projectId: string }) {
  const [result, setResult] = useState<ArchiveRelinkResult>();
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  async function request(repair?: ArchiveRelink["repair"]) {
    if (working.current || useStudioStore.getState().workspace?.project.id !== projectId) return;
    const reply = captureWorkspaceReply();
    working.current = true;
    setBusy(true);
    try {
      if (!await flushPendingSaves()) throw new Error("请先完成保存。");
      if (!reply.active()) return;
      const next = await getDesktopClient().relinkArchiveMedia({ projectId, repair });
      if (reply.active()) setResult(next);
    } catch (error) {
      if (reply.active()) setResult({ issues: [], message: error instanceof Error ? error.message : "请重新扫描。" });
    } finally {
      working.current = false;
      if (reply.active()) setBusy(false);
    }
  }
  return <div className="space-y-1">
    <button type="button" className="btn-secondary text-[11px]" disabled={busy} onClick={() => void request()}>
      {busy ? "正在核对…" : "扫描素材缺件与跨集重连"}
    </button>
    {result && <div className="text-[11px] max-h-52 overflow-auto break-all">
      <p role="status">{result.message}</p>
      {result.issues.map((item, i) => <details key={item.basis + i} className="mt-2">
        <summary className="cursor-pointer">{labels[item.kind]} · {item.path} · {item.impacted.length} 集</summary>
        {!item.impacted.length && <p>未定位当前引用，不代表无人使用。</p>}
        {item.impacted.map(e => <p key={e.episode}>{e.episode} · {e.shots.join("，")}</p>)}
        {item.expected && <>
          <p>原始 SHA-256 {item.expected}</p>
          <button type="button" disabled={busy} className="btn-secondary"
            onClick={() => void request({ path: item.path, basis: item.basis })}>选文件核对，不覆盖原件</button>
        </>}
      </details>)}
    </div>}
  </div>;
}
