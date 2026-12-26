import { useRef, useState } from "react";
import { ModalShell } from "../../components/ui/OverlayShell";
import { previewTransitions, transitionLabels, validateTransitions } from "@shared/batch-transitions";
import { getDesktopClient } from "../../lib/desktop-client";
import { captureWorkspaceReply, cleanIpcError } from "../../store/studio-session";
import { recordTransitions } from "../../store/transition-journal";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

export function TransitionReview({ preview, close, saved }: {
  preview: ReturnType<typeof previewTransitions>;
  close: () => void;
  saved: () => void;
}) {
  const { request, rows, before, after, problem, subtitleCount, staleSubtitles } = preview;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);

  async function confirm() {
    if (problem || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    const reply = captureWorkspaceReply();
    try {
      if (!await flushPendingSaves()) throw new Error("当前有未保存的修改。");
      const studio = useStudioStore.getState();
      if (!reply.active() || studio.workspace?.project.id !== request.projectId || studio.activeEpisodeId !== request.episodeId)
        throw new Error("作品或分集已切换，请重新核对选择。");
      if (useEditHistoryStore.getState().replaying) throw new Error("请等待撤销或重做完成。");
      validateTransitions(studio.workspace, request);
      const { workspace, inverse } = await getDesktopClient().batchTransitions(request);
      if (!reply.active()) return;
      const applied = reply.apply(workspace);
      useEditHistoryStore.setState(state => recordTransitions(state, request, inverse));
      studio.showToast(applied ? "已保存 " + request.changes.length + " 处转场，可整批撤销。" : "已保存转场，作品另有更新，请刷新核对。");
      saved();
    } catch (err) {
      if (reply.active()) setError(cleanIpcError(err, "请重新打开并核对接缝状态。"));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return <ModalShell open ariaLabel="核对转场差异" disableClose={busy} onClose={close}
    maxWidthClass="max-w-[680px]" className="bg-[var(--bg-surface)] text-[var(--text-primary)]">
    <div className="p-4 text-sm flex flex-col gap-3 max-h-[80vh]" data-testid="batch-transition-review">
      <h3 className="font-semibold">核对转场差异 · 更改 {request.changes.length} 处，跳过 {rows.length - request.changes.length} 处</h3>
      <p>仅改所选镜头的出镜转场。整集预计 {before.toFixed(2)} 秒 → {after.toFixed(2)} 秒，实际时长以音画对齐后为准。</p>
      <p>保留原素材、选版、裁切和声音。不会发起生成或收费。请复看相邻镜头和音乐节拍。</p>
      <p>{subtitleCount ? "保留整集字幕 " + subtitleCount + " 条。" + (staleSubtitles ?
        "变更后字幕待复核，将暂停使用，请重新对齐。" : "字幕时钟仍有效，请检查阅读时间。")
        : "逐镜字幕内容不变，请复核叠化区间的可读性。"}</p>
      <ul className="overflow-y-auto min-h-0 divide-y divide-[var(--border-subtle)]">
        {rows.map(row => <li key={row.id} className="py-2">
          <div>{row.title} {row.nextTitle && " → " + row.nextTitle}</div>
          {!row.reason && row.prevTitle && <div className="text-xs">前一接缝来自「{row.prevTitle}」，仅当该镜也在更改清单中时才会调整。</div>}
          <div className="text-xs text-[var(--text-secondary)]">
            {transitionLabels[row.from]}{row.reason ? " · 跳过，" + row.reason : " → " + transitionLabels[row.to]}
            {!row.reason && (row.from === "dissolve" || row.to === "dissolve") && " · 叠化设置 " + row.duration.toFixed(2) + " 秒"}
          </div>
        </li>)}
      </ul>
      {(problem || error) && <p role="alert">{problem || error}</p>}
      <div className="flex justify-end gap-2">
        <button className="btn-secondary" type="button" disabled={busy} onClick={close}>取消</button>
        <button className="btn-primary" type="button" disabled={!!problem || !!error || busy}
          onClick={() => void confirm()}>{busy ? "保存中" : "确认更改 " + request.changes.length + " 处"}</button>
      </div>
    </div>
  </ModalShell>;
}
