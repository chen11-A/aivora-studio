import { useEffect, useMemo, useRef, useState } from "react";
import { resolveActiveVisualTake } from "@shared/media-selection";
import type { ShotFeedback, ShotFeedbackAnnotation, ShotFeedbackInput } from "@shared/types/shot-feedback";
import { ModalShell } from "../../components/ui/OverlayShell";
import { ShotReworkImpactCard } from "../../components/ShotReworkImpactCard";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { FrameAnnotationCanvas } from "./FrameAnnotationCanvas";

export type FeedbackContext = Omit<ShotFeedbackInput, "text"> & { shotTitle: string };
export function ShotFeedbackPanel({ context, onClose }: { context: FeedbackContext | null; onClose: () => void }) {
  const workspace = useStudioStore((s) => s.workspace);
  const [text, setText] = useState("");
  const [annotations, setAnnotations] = useState<ShotFeedbackAnnotation[]>([]);
  const [items, setItems] = useState<ShotFeedback[]>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const latestContext = useRef(context);
  latestContext.current = context;

  const previewImageUrl = useMemo(() => {
    if (!context || !workspace || workspace.project.id !== context.projectId) return null;
    const shot = workspace.shots.find((s) => s.id === context.shotId);
    if (!shot) return null;
    const activeTake = resolveActiveVisualTake(shot, workspace.takes);
    const imageTake = activeTake?.kind === "image"
      ? activeTake
      : workspace.takes.find((t) => t.shotId === shot.id && t.kind === "image" && t.isSelected) ?? null;
    if (!imageTake) return null;
    return getDesktopClient().mediaUrl(workspace.project.id, imageTake.mediaPath);
  }, [context, workspace]);

  useEffect(() => {
    if (!context) return;
    let cancelled = false;
    setText(""); setAnnotations([]); setItems([]); setMessage("");
    void getDesktopClient().listShotFeedback(context.projectId, context.shotId).then((records) => { if (!cancelled) setItems(records); }).catch((error: unknown) => { if (!cancelled) setMessage(String(error)); });
    return () => { cancelled = true; };
  }, [context]);

  async function save() {
    if (!context || !text.trim() || busy) return;
    setBusy(true); setMessage("");
    try {
      const payload: ShotFeedbackInput = {
        ...context,
        text,
        ...(annotations.length > 0 ? { annotations } : {}),
      };
      const record = await getDesktopClient().saveShotFeedback(payload);
      if (latestContext.current === context) {
        setItems((old) => [...old, record]);
        setText("");
        setAnnotations([]);
        setMessage("意见已保存在作品中，尚未发送给 AI。");
      }
    } catch (error) { if (latestContext.current === context) setMessage(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  return <ModalShell open={Boolean(context)} onClose={onClose} ariaLabel="记录镜头意见" testId="shot-feedback-modal" maxWidthClass="max-w-[560px]">
    {context && <div className="p-4 flex flex-col gap-3 bg-[var(--bg-surface)] text-[var(--text-primary)] max-h-[85vh] overflow-y-auto">
      <div className="flex justify-between"><strong>记录镜头意见 · {context.shotTitle}</strong><button type="button" onClick={onClose}>关闭</button></div>
      <div className="text-xs text-[var(--text-secondary)]">成片 {context.episodeTimeSec?.toFixed(2) ?? "未知"} 秒 · 源画面估算 {context.sourceTimeSec?.toFixed(2) ?? "未知"} 秒。意见绑定当前版本和相邻镜头；源帧需在画面中复核。此处不会上传素材或调用 AI。</div>
      {workspace && workspace.project.id === context.projectId && (
        <ShotReworkImpactCard workspace={workspace} shotId={context.shotId} onAfterLaunch={onClose} />
      )}
      <FrameAnnotationCanvas
        aspectRatio={workspace?.project.aspectRatio ?? "16:9"}
        previewImageUrl={previewImageUrl}
        annotations={annotations}
        onChange={setAnnotations}
      />
      <textarea aria-label="镜头意见" value={text} onChange={(event) => setText(event.target.value)} rows={3} maxLength={4000} placeholder="例如：信从哪里来？不要悬浮，保留其他镜头和声音。" className="rounded border border-[var(--border-subtle)] bg-[var(--bg-inset)] p-2 text-xs" />
      <div className="flex gap-2"><button type="button" className="btn-primary" disabled={busy || !text.trim()} onClick={() => void save()}>保存意见</button><button type="button" className="btn-secondary" onClick={() => { useStudioStore.getState().selectShot(context.shotId); void useStudioStore.getState().setStage("storyboard"); onClose(); }}>去分镜查看动作精修</button></div>
      {message && <div role="status" className="text-xs">{message}</div>}
      <div className="max-h-40 overflow-auto text-xs">{items.map((item) => <div key={item.id} className="border-t py-2 flex flex-col gap-1"><div>{item.text} {item.status === "resolved" && <span className="ml-1 px-1 rounded bg-emerald-500/15 text-emerald-600 text-[10px]">已解决</span>}</div>{item.annotations && item.annotations.length > 0 && <div className="flex flex-wrap gap-1">{item.annotations.map((ann) => <span key={ann.id} className="px-1.5 py-0.5 rounded bg-[var(--bg-inset)] border border-[var(--border-subtle)] text-[10px]">{ann.kind === "rect" ? "框" : "点"}·{ann.label}</span>)}</div>}<div className="opacity-70">{item.createdAt} · 版本 {item.takeId ?? "未知"} · {item.episodeDigest === context.expectedEpisodeDigest ? "当前分集记录，素材仍需核验" : "旧分集版本，需复核"} · 素材摘要 {item.mediaSha256 ? item.mediaSha256.slice(0, 12) : "未知"}</div></div>)}</div>
    </div>}
  </ModalShell>;
}
