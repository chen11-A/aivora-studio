import { useEffect, useRef, useState } from "react";
import type { CreativeDecision, CreativeScope, CreativeResponse } from "@shared/types/creative-decision";
import { getDesktopClient } from "../../lib/desktop-client";
import { captureWorkspaceReply, cleanIpcError } from "../../store/studio-session";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

// Callers memoize the scope. Drop stale replies after navigation or even a same-ID reopen.
export function useCreativeDecisions(scope: CreativeScope) {
  const workspace = useStudioStore(s => s.workspace);
  const saveState = useStudioStore(s => s.saveState);
  const [rows, setRows] = useState<CreativeDecision[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const epoch = useRef(0);

  useEffect(() => {
    const reply = captureWorkspaceReply();
    const seq = ++epoch.current;
    setRows([]);
    setError("");
    setBusy(false);
    if (workspace?.project.id !== scope.projectId || workspace.readOnlyReason ||
        saveState === "saving" || saveState === "error") return;
    const valid = () => seq === epoch.current && reply.active();
    void Promise.resolve().then(() => getDesktopClient().readCreativeDecisions(scope))
      .then(data => { if (valid()) setRows(data); })
      .catch(err => { if (valid()) setError(cleanIpcError(err, "无法读取确认记录。")); });
    return () => { ++epoch.current; };
  }, [scope, workspace, saveState, revision]);

  async function record(item: CreativeDecision, accept: boolean, response?: CreativeResponse, note?: string) {
    if (busy || !rows.includes(item)) return;
    const reply = captureWorkspaceReply();
    const seq = epoch.current;
    const valid = () => seq === epoch.current && reply.active() && useStudioStore.getState().workspace === workspace;
    setBusy(true);
    setError("");
    try {
      if (!(await flushPendingSaves())) throw new Error("请先完成保存。");
      if (!valid()) return;
      const next = await getDesktopClient().saveCreativeDecision({
        scope, topic: item.topic, expectedRevision: item.revision, expectedBasis: item.basis, accept, response, note,
      });
      if (valid()) setRows(next);
    } catch (err) {
      if (valid()) setError(cleanIpcError(err, "未保存，请刷新后重试。"));
    } finally {
      if (valid()) setBusy(false);
    }
  }

  const notice = workspace?.readOnlyReason || (saveState === "error" ? "请先处理保存失败。" : error);
  return { rows, notice, busy, record, refresh: () => setRevision(value => value + 1) };
}
