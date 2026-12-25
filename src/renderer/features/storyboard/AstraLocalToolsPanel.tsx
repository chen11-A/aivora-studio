import { useEffect, useRef, useState } from "react";
import { parseAstraLocalTools, type AstraLocalToolResult } from "@shared/types/astra-local-tools";
import type { ShotFeedbackAiTurn } from "@shared/types/shot-feedback-ai";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

export function AstraLocalToolsPanel({ turn }: { turn: ShotFeedbackAiTurn }) {
  const tools = parseAstraLocalTools(turn.rawResponse), [result, setResult] = useState<AstraLocalToolResult | null>(null);
  const [changes, setChanges] = useState<Array<{ id: string; createdAt: string }>>([]), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const mounted = useRef(false);
  const current = () => mounted.current && useStudioStore.getState().workspace?.project.id === turn.projectId && useStudioStore.getState().activeShotId === turn.shotId;
  useEffect(() => { mounted.current = true; void getDesktopClient().listAstraLocalChanges({ projectId: turn.projectId, turnId: turn.id }).then((rows) => { if (mounted.current) setChanges(rows); }).catch(() => undefined); return () => { mounted.current = false; }; }, [turn.projectId, turn.id]);
  if (!tools.length && !changes.length) return null;
  const run = async (toolIndex: number) => {
    setBusy(true); setError(""); setResult(null);
    try {
      if (!(await flushPendingSaves())) throw new Error("请先完成作品保存。");
      const value = await getDesktopClient().runAstraLocalTool({ projectId: turn.projectId, shotId: turn.shotId, turnId: turn.id, toolIndex });
      if (current()) setResult(value);
    } catch (e) { if (current()) setError(e instanceof Error ? e.message : String(e)); } finally { if (mounted.current) setBusy(false); }
  };
  const apply = async () => {
    if (!result?.approvalId) return; setBusy(true); setError("");
    try {
      if (!(await flushPendingSaves())) throw new Error("请先完成作品保存。");
      const applied = await getDesktopClient().applyAstraLocalCut({ projectId: turn.projectId, shotId: turn.shotId, turnId: turn.id, approvalId: result.approvalId });
      if (current()) { useStudioStore.getState().applyIncomingWorkspace(applied.workspace); setResult(null); setChanges((items) => [{ id: applied.changeId, createdAt: new Date().toISOString() }, ...items]); }
    } catch (e) { if (current()) setError(e instanceof Error ? e.message : String(e)); } finally { if (mounted.current) setBusy(false); }
  };
  const undo = async (changeId: string) => {
    setBusy(true); setError("");
    try { if (!(await flushPendingSaves())) throw new Error("请先完成作品保存。"); const ws = await getDesktopClient().undoAstraLocalCut({ projectId: turn.projectId, turnId: turn.id, changeId }); if (current()) { useStudioStore.getState().applyIncomingWorkspace(ws); setChanges((items) => items.filter((item) => item.id !== changeId)); } }
    catch (e) { if (current()) setError(e instanceof Error ? e.message : String(e)); } finally { if (mounted.current) setBusy(false); }
  };
  const labels = { read_current_shot: "本地读取当前镜文字与选版信息", show_keyframe: "本地查看当前选版关键帧", preview_timeline: "本地读取整集时间轴和素材时长", preview_cut: "在隔离副本试排裁切并渲染接缝预览" };
  return <div className="border rounded p-2 my-1" data-testid="astra-local-tools">
    <p>模型建议以下本地工具；不会自动执行。关键帧只在本机显示，当前文本模型看不到画面；试排会复制本集选版和作品素材到隔离缓存（上限 2 GiB），不上传媒体。</p>
    {tools.map((tool, i) => <button key={i} type="button" disabled={busy} onClick={() => void run(i)}>允许：{labels[tool.kind]}{tool.kind === "show_keyframe" ? `（${tool.edge === "first" ? "首帧" : "尾帧"}）` : tool.kind === "preview_cut" ? `（${tool.trimInSec}–${tool.trimOutSec} 秒）` : ""}</button>)}
    {result && <div><p role="status">{result.message}</p>{result.mediaPath && (result.kind === "show_keyframe" ? <img alt="本地关键帧，未发送模型" src={getDesktopClient().mediaUrl(turn.projectId, result.mediaPath)} /> : <video controls src={getDesktopClient().mediaUrl(turn.projectId, result.mediaPath)} />)}{result.text && <details open><summary>本地结果与变更差异</summary><pre className="whitespace-pre-wrap break-all max-h-48 overflow-auto">{result.text}</pre></details>}{result.approvalId && <button type="button" disabled={busy} onClick={() => void apply()}>确认采纳此裁切</button>}</div>}
    {changes.map((change) => <button key={change.id} type="button" disabled={busy} onClick={() => void undo(change.id)}>撤销本地工具裁切（{change.createdAt}）</button>)}
    {error && <p role="alert">{error}</p>}
  </div>;
}
