import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import type { Shot } from "@shared/types/domain";
import type { TitleShotPlan, TitleShotReply } from "@shared/title-shot";
import { isEpisodeFrozen } from "@shared/rework-impact";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { captureWorkspaceReply, cleanIpcError } from "../../store/studio-session";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

type Preview = Extract<TitleShotReply, { action: "preview" }>;
type Scope = { projectId: string; episodeId: string; shotId: string; requestId: string };

function cancel(scope: Scope | null) {
  if (scope) void getDesktopClient().titleShot({ ...scope, action: "cancel" }).catch(() => undefined);
}

export function TitleShotButton({ shot }: { shot: Shot }) {
  const ws = useStudioStore(s => s.workspace);
  const toast = useStudioStore(s => s.showToast);
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState<TitleShotPlan>({ title: shot.title.length <= 14 ? shot.title : "",
    subtitle: "", preset: "chapter_title", tone: "ink" });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [played, setPlayed] = useState(false);
  const [busy, setBusy] = useState<"preview" | "save" | null>(null);
  const [error, setError] = useState("");
  const current = useRef<Scope | null>(null);
  const inflight = useRef(false);
  useEffect(() => () => { cancel(current.current); current.current = null; }, []);

  function clear() {
    cancel(current.current);
    current.current = null;
    inflight.current = false;
    setPreview(null);
    setConfirmed(false);
    setPlayed(false);
    setBusy(null);
    setError("");
  }

  async function execute(action: "save" | "preview") {
    if (!ws || inflight.current) return;
    if (action === "preview") clear();
    const scope = action === "preview"
      ? { projectId: ws.project.id, episodeId: shot.episodeId, shotId: shot.id, requestId: crypto.randomUUID() }
      : current.current;
    if (!scope || (action === "save" && (!preview || !confirmed || !played))) return;
    current.current = scope;
    inflight.current = true;
    const reply = captureWorkspaceReply();
    const visible = () => {
      const state = useStudioStore.getState();
      return current.current === scope && reply.active() && state.activeEpisodeId === scope.episodeId &&
        state.activeShotId === scope.shotId;
    };
    setBusy(action);
    setError("");
    try {
      if (!await flushPendingSaves()) throw new Error("请先完成镜头保存。");
      if (!visible()) return;
      const before = useStudioStore.getState().workspace;
      const latest = before?.shots.find(s => s.id === shot.id && s.episodeId === shot.episodeId);
      if (!latest || latest.title !== shot.title || latest.durationSec !== shot.durationSec)
        throw new Error("镜头已更改，请重新打开。");
      const result = await getDesktopClient().titleShot(action === "save" && preview
        ? { ...scope, action: "save", token: preview.token, sha256: preview.sha256, rightsConfirmed: true }
        : { ...scope, action: "preview", updatedAt: latest.updatedAt, plan });
      if (result.action === "save") {
        if (reply.active()) {
          if (before === useStudioStore.getState().workspace && reply.apply(result.workspace))
            toast("已添加静音视频候选，未更改选版及原音轨。");
          else toast("候选已保存，当前作品另有改动，请刷新查看。");
        }
        if (current.current === scope) { current.current = null; clear(); setOpen(false); }
      } else if (result.action === "preview") {
        if (visible()) setPreview(result);
        else cancel(scope);
      }
    } catch (err) {
      if (visible()) {
        clear();
        setError(cleanIpcError(err, "请重新核对镜头及候选列表。"));
      }
    } finally {
      if (current.current === scope) { setBusy(null); inflight.current = false; }
    }
  }

  if (!ws) return null;
  const protection = ws.readOnlyReason || (shot.locked || isEpisodeFrozen(ws, shot.episodeId) ? "本镜已锁或本集已签核" : "");
  return <>
    <button type="button" className="btn-secondary text-xs" disabled={!!protection} title={protection || "本地制作独立视频候选"}
      onClick={() => setOpen(true)}>制作文字镜头</button>
    {typeof document !== "undefined" && createPortal(<div onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (busy !== "save") { clear(); setOpen(false); }
    }}>
    <ModalShell open={open} ariaLabel="本机制作文字镜头" disableClose={busy === "save"}
      onClose={() => { clear(); setOpen(false); }} maxWidthClass="max-w-[660px]" className="bg-[var(--bg-surface)] text-[var(--text-primary)]">
      <div className="p-4 max-h-[82vh] overflow-auto space-y-3 text-sm">
        <h3 className="font-semibold">{shot.title} · 本机制作文字镜头</h3>
        <p>独立静音画面，仅生成候选。原版、声音和相邻镜不变。支持 1–10 秒、无裁切变速或包装卡的镜头。</p>
        <fieldset className="grid gap-2" disabled={!!busy} onChange={clear}>
          <label>版式 <select className="input-field" value={plan.preset}
            onChange={e => setPlan({ ...plan, preset: e.target.value === "chapter_title" ? "chapter_title" : "cliffhanger_outro" })}>
            <option value="chapter_title">章节标题</option><option value="cliffhanger_outro">片尾悬念</option>
          </select></label>
          <label>底色 <select className="input-field" value={plan.tone}
            onChange={e => setPlan({ ...plan, tone: e.target.value === "ink" ? "ink" : "ember" })}>
            <option value="ink">墨青</option><option value="ember">赤褐</option>
          </select></label>
          <label>标题 <input className="input-field" maxLength={14} value={plan.title} onChange={e => setPlan({ ...plan, title: e.target.value })} /></label>
          <label>副标题 <input className="input-field" maxLength={24} value={plan.subtitle} onChange={e => setPlan({ ...plan, subtitle: e.target.value })} /></label>
        </fieldset>
        {preview && <>
          <video controls muted playsInline className="w-full max-h-[36vh]" src={preview.videoUrl}
            onEnded={() => setPlayed(true)} onError={() => { setPlayed(false); setError("无法播放，请重新试排。"); }} />
          <p>{preview.summary} · {preview.sha256.slice(0, 12)}</p>
          <label><input type="checkbox" checked={confirmed} disabled={!played || !!busy}
            onChange={e => setConfirmed(e.target.checked)} /> 已播放并检查字形、遮挡和阅读时间，确认有权使用这些文字</label>
        </>}
        {error && <p role="alert">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-secondary" disabled={busy === "save"}
            onClick={() => { clear(); setOpen(false); }}>{busy === "preview" ? "取消渲染" : "关闭"}</button>
          <button type="button" className="btn-secondary" disabled={!!busy || !plan.title.trim() || !!protection}
            onClick={() => void execute("preview")}>{busy === "preview" ? "正在渲染" : "本机试排"}</button>
          <button type="button" className="btn-primary" disabled={!!busy || !played || !confirmed || !preview || !!protection}
            onClick={() => void execute("save")}>只加入视频候选</button>
        </div>
      </div>
    </ModalShell></div>, document.body)}
  </>;
}
