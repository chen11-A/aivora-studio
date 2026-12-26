import { useEffect, useRef, useState } from "react";
import type { ShotFeedback, ShotFeedbackInput } from "@shared/types/shot-feedback";
import { ModalShell } from "../../components/ui/OverlayShell";
import { ShotReworkImpactCard } from "../../components/ShotReworkImpactCard";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";

export type FeedbackContext = Omit<ShotFeedbackInput, "text"> & { shotTitle: string };
export function ShotFeedbackPanel({ context, onClose }: { context: FeedbackContext | null; onClose: () => void }) {
  const workspace = useStudioStore((s) => s.workspace);
  const [text, setText] = useState("");
  const [items, setItems] = useState<ShotFeedback[]>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const latestContext = useRef(context);
  latestContext.current = context;
  useEffect(() => {
    if (!context) return;
    let cancelled = false;
    setText(""); setItems([]); setMessage("");
    void getDesktopClient().listShotFeedback(context.projectId, context.shotId).then((records) => { if (!cancelled) setItems(records); }).catch((error: unknown) => { if (!cancelled) setMessage(String(error)); });
    return () => { cancelled = true; };
  }, [context]);
  async function save() {
    if (!context || !text.trim() || busy) return;
    setBusy(true); setMessage("");
    try {
      const record = await getDesktopClient().saveShotFeedback({ ...context, text });
      if (latestContext.current === context) { setItems((old) => [...old, record]); setText(""); setMessage("意见已保存在作品中，尚未发送给 AI。"); }
    } catch (error) { if (latestContext.current === context) setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }
  return <ModalShell open={Boolean(context)} onClose={onClose} ariaLabel="记录镜头意见" testId="shot-feedback-modal">
    {context && <div className="p-4 flex flex-col gap-3 bg-[var(--bg-surface)] text-[var(--text-primary)]">
      <div className="flex justify-between"><strong>记录镜头意见 · {context.shotTitle}</strong><button type="button" onClick={onClose}>关闭</button></div>
      <div className="text-xs text-[var(--text-secondary)]">成片 {context.episodeTimeSec?.toFixed(2) ?? "未知"} 秒 · 源画面估算 {context.sourceTimeSec?.toFixed(2) ?? "未知"} 秒。意见绑定当前版本和相邻镜头；源帧需在画面中复核。此处不会上传素材或调用 AI。</div>
      {workspace && workspace.project.id === context.projectId && (
        <ShotReworkImpactCard workspace={workspace} shotId={context.shotId} onAfterLaunch={onClose} />
      )}
      <textarea aria-label="镜头意见" value={text} onChange={(event) => setText(event.target.value)} rows={4} maxLength={4000} placeholder="例如：信从哪里来？不要悬浮，保留其他镜头和声音。" />
      <div className="flex gap-2"><button type="button" className="btn-primary" disabled={busy || !text.trim()} onClick={() => void save()}>保存意见</button><button type="button" className="btn-secondary" onClick={() => { useStudioStore.getState().selectShot(context.shotId); void useStudioStore.getState().setStage("storyboard"); onClose(); }}>去分镜查看动作精修</button></div>
      {message && <div role="status" className="text-xs">{message}</div>}
      <div className="max-h-40 overflow-auto text-xs">{items.map((item) => <div key={item.id} className="border-t py-2">{item.text}<div className="opacity-70">{item.createdAt} · 版本 {item.takeId ?? "未知"} · {item.episodeDigest === context.expectedEpisodeDigest ? "当前分集记录，素材仍需核验" : "旧分集版本，需复核"} · 素材摘要 {item.mediaSha256 ? item.mediaSha256.slice(0, 12) : "未知"}</div></div>)}</div>
    </div>}
  </ModalShell>;
}
