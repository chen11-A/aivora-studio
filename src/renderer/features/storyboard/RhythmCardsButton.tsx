import { useMemo, useState } from "react";
import { Clapperboard, X } from "lucide-react";
import { isEpisodeFrozen } from "@shared/rework-impact";
import { rhythmPlan } from "@shared/rhythm-cards";
import { evaluateEpisodeScriptSyncStatus } from "@shared/script-sync";
import type { ProjectWorkspace } from "@shared/types/domain";
import { ModalShell } from "../../components/ui/OverlayShell";
import { getDesktopClient } from "../../lib/desktop-client";
import { captureWorkspaceReply, cleanIpcError } from "../../store/studio-session";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";
import { useFinalizedPreviewTimeline } from "../editor/useFinalizedPreviewTimeline";
import { ScenePlayer } from "./ScenePreviewButton";

function EpisodeRehearsal({ ws, episodeId }: { ws: ProjectWorkspace; episodeId: string }) {
  const plan = useFinalizedPreviewTimeline(ws, episodeId);
  if (plan.error) return <p role="alert">{plan.error} <button type="button" onClick={plan.retry} className="underline">重试</button></p>;
  if (!plan.synced || !plan.timeline) return <p role="status">正在同步本集节奏…</p>;
  return <ScenePlayer key={plan.timeline.snapshotKey} workspace={ws} timeline={plan.timeline} episode />;
}

const actionClass = "aivora-pressable px-2.5 py-1.5 rounded-md text-xs cursor-pointer disabled:cursor-not-allowed disabled:opacity-50";

export function RhythmCardsButton({ shotId, pauseClip }: { shotId?: string; pauseClip?: () => void }) {
  const ws = useStudioStore(s => s.workspace);
  const episodeId = useStudioStore(s => s.activeEpisodeId);
  const showToast = useStudioStore(s => s.showToast);
  const [dialog, setDialog] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const plan = useMemo(() => ws && episodeId ? rhythmPlan(ws, episodeId) : null, [ws, episodeId]);
  const frozen = useMemo(() => Boolean(ws && episodeId && isEpisodeFrozen(ws, episodeId)), [ws, episodeId]);
  if (!ws || !episodeId || !plan) return null;
  const key = JSON.stringify([ws.project.id, episodeId]);
  const open = dialog === key;
  const protection = ws.readOnlyReason || (frozen ? "本集已签核或交付" : "");
  const fillTargets = plan.vacant.filter(s => shotId === undefined || s.id === shotId);

  async function change(batchId?: string) {
    if (!ws || !episodeId || busy || protection) return;
    const reply = captureWorkspaceReply();
    const inView = () => {
      const state = useStudioStore.getState();
      return reply.active() && state.activeEpisodeId === episodeId &&
        (shotId === undefined || state.activeShotId === shotId);
    };
    setBusy(true);
    setNotice("");
    try {
      if (!await flushPendingSaves()) throw new Error("请先完成本次保存，再修改节奏卡。");
      const current = useStudioStore.getState().workspace;
      if (!current || !inView()) return;
      const request = { projectId: ws.project.id, episodeId };
      const client = getDesktopClient();
      const available = new Map(rhythmPlan(current, episodeId).vacant.map(s => [s.id, s]));
      const targets = batchId ? [] : fillTargets.map(s => {
        const latest = available.get(s.id);
        if (!latest) throw new Error("分镜已有变化，请重新核对空镜。");
        return { id: latest.id, updatedAt: latest.updatedAt };
      });
      const result = await client.manageRhythmCards(batchId
        ? { ...request, action: "undo", batchId }
        : { ...request, action: "fill", targets });
      if (!reply.active()) return;
      if (!result.ok) throw new Error(result.message);
      // A later notification can contain new versions. Don't replace them with an older snapshot.
      const latest = useStudioStore.getState().workspace;
      if (latest && latest !== current && latest.project.updatedAt > result.workspace.project.updatedAt) {
        throw new Error("节奏卡已保存，作品另有更新，请重开查看。");
      }
      reply.apply(result.workspace);
      if (inView()) {
        if (shotId) showToast("已补本镜节奏卡。在「本集节奏」可播放或撤回。");
        else setNotice(result.message);
      }
    } catch (error) {
      const message = cleanIpcError(error, "修改节奏卡失败，请重开核对。");
      if (inView()) {
        if (shotId) showToast(message);
        else setNotice(message);
      }
    } finally {
      setBusy(false);
    }
  }

  if (shotId !== undefined) {
    const unavailable = protection || (!fillTargets.length ? "镜头已锁定或已有画面版本" : "");
    return (
      <button type="button" data-testid="fill-shot-rhythm-card" disabled={!!unavailable || busy}
        title={unavailable || "只补这一镜，使用本地占位卡，不外发"} onClick={() => void change()}
        className={actionClass + " bg-[var(--bg-inset)]"}>
        {busy ? "正在补卡…" : "补本镜节奏卡"}
      </button>
    );
  }
  return (
    <>
      <button type="button" data-testid="episode-rhythm" onClick={() => { pauseClip?.(); setNotice(""); setDialog(key); }}
        title="只给本集未锁定的空镜补卡，播放节奏试片"
        className="aivora-pressable h-7 px-2 rounded-md bg-[var(--accent-primary-soft)] text-[var(--accent-primary-text)] text-[11px] inline-flex items-center gap-1 cursor-pointer">
        <Clapperboard className="w-3 h-3 hidden sm:block" />本集节奏
      </button>
      <ModalShell open={open} ariaLabel="本集节奏" testId="episode-rhythm-dialog" disableClose={busy}
        onClose={() => setDialog(null)} maxWidthClass="max-w-[780px]" className="bg-[var(--bg-surface)] text-[var(--text-primary)]">
        <div className="flex flex-col gap-3 p-4 whitespace-normal max-h-[88vh] overflow-y-auto text-xs">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-base font-semibold">本集节奏 · 本地试片</h2>
            <button type="button" aria-label="关闭本集节奏" disabled={busy} onClick={() => setDialog(null)}><X className="h-4 w-4" /></button>
          </div>
          <p>已有画面版本 {plan.existingCount} 镜，空镜 {fillTargets.length} 镜可补卡，锁定空镜 {plan.protectedCount} 镜跳过。
            占位卡不外发、不用于正式成片。返回分镜修改台词、时长后可再次播放。</p>
          <div className="flex gap-2 flex-wrap items-center">
            <button type="button" data-testid="fill-rhythm-cards" disabled={!!protection || busy || !fillTargets.length}
              className={actionClass + " text-white bg-[var(--accent-primary)]"} onClick={() => void change()}>
              {fillTargets.length ? `补 ${fillTargets.length} 镜占位卡` : "暂无可补空镜"}
            </button>
            {plan.batches.map((group, index) => (
              <button type="button" key={group.id} data-testid={`undo-rhythm-${group.id}`}
                title={`本批建立于 ${new Date(group.created).toLocaleString()}，只撤回占位卡`}
                disabled={!!protection || busy || group.count !== group.takes.length}
                className={actionClass + " border border-[var(--border-subtle)]"} onClick={() => void change(group.id)}>
                {group.count !== group.takes.length ? "批次已变化，保留图卡"
                  : `撤回${index === 0 ? "最近一批" : "第 " + (plan.batches.length - index) + " 批"} · ${group.count} 张`}
              </button>
            ))}
          </div>
          <p role="status" className="text-[var(--accent-amber-text)]">{protection || notice}</p>
          <p className="text-[var(--text-secondary)]">
            {evaluateEpisodeScriptSyncStatus(ws, episodeId).isStale && "剧本已改，当前播放旧分镜。"}
            仅播放镜头与已有声音，缺图时可看文字提示。含配乐与特效的试片可在剪辑页导出。
          </p>
          {open && !busy && <EpisodeRehearsal ws={ws} episodeId={episodeId} />}
        </div>
      </ModalShell>
    </>
  );
}
