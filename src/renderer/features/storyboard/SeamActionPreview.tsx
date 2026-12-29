import { useLayoutEffect, useState } from "react";
import { resolveActiveVisualTake, resolveShotTrimWindow } from "@shared/media-selection";
import type { ProjectWorkspace } from "@shared/types/domain";
import { studioSessionToken, useStudioStore } from "../../store/useStudioStore";

type State = Pick<ReturnType<typeof useStudioStore.getState>, "workspace" | "activeEpisodeId" | "activeShotId">;

function actions(ws: ProjectWorkspace, episodeId: string | null, activeId: string | null, shotId: string) {
  const shots = ws.shots.filter(s => s.episodeId === episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  const index = shots.findIndex(s => s.id === activeId);
  const shot = shots[index];
  if (!shot || shot.id !== shotId) return [];
  const prev = shots[index - 1];
  const take = prev && resolveActiveVisualTake(prev, ws.takes);
  const cut = prev && resolveShotTrimWindow(prev);
  return (shot.seamState?.seamContinuations ?? []).filter(c =>
    c.status === "packed_awaiting_manual_flow" && c.placement === "replace_next" &&
    c.nextShotId === shot.id && c.actionBeat.trim()
  ).map(c => {
    const reason = !prev || prev.id !== c.prevShotId ? "上镜已变化"
      : !take || take.id !== c.sourcePrevTakeId ? "上镜采用版本已变化或不可用"
      : !cut || cut.trimInSec !== c.sourcePrevTrimInSec || cut.trimOutSec !== c.sourcePrevTrimOutSec ? "上镜裁点已变化" : "";
    return {
      id: c.id, beat: c.actionBeat, draft: shot.visualPrompt, reason, included: shot.visualPrompt.includes(c.actionBeat),
      source: `上镜「${prev?.title || index}」 · ${c.sourcePrevTakeId} · ${c.sourcePrevTrimInSec}–${c.sourcePrevTrimOutSec} 秒`,
      stamp: JSON.stringify([ws.project.id, episodeId, shotId, c.id, c.prevShotId, c.sourcePrevTakeId,
        c.sourcePrevTrimInSec, c.sourcePrevTrimOutSec, c.actionBeat, c.updatedAt]),
    };
  });
}

function read(state: State, shotId: string) {
  return state.workspace ? actions(state.workspace, state.activeEpisodeId, state.activeShotId, shotId) : [];
}

type Action = ReturnType<typeof read>[number];
type Review = { action: Action; appended: string; applied: boolean };

export function SeamActionPreview({ shotId }: { shotId: string }) {
  const session = useStudioStore(studioSessionToken);
  const project = useStudioStore(s => s.workspace?.project.id);
  return <ActionPanel key={JSON.stringify([session, project, shotId])} shotId={shotId} session={session} />;
}

function ActionPanel({ shotId, session }: { shotId: string; session: number }) {
  const workspace = useStudioStore(s => s.workspace);
  const activeEpisodeId = useStudioStore(s => s.activeEpisodeId);
  const activeShotId = useStudioStore(s => s.activeShotId);
  const rows = read({ workspace, activeEpisodeId, activeShotId }, shotId);
  const [review, setReview] = useState<Review | null>(null);
  const [expired, setExpired] = useState(false);

  function valid(row: Action | undefined, r: Review) {
    return row?.stamp === r.action.stamp && row.draft === (r.applied ? r.appended : r.action.draft)
      && !row.reason && (r.applied || !row.included);
  }

  function commit(r: Review) {
    const live = useStudioStore.getState();
    if (session !== studioSessionToken() || !valid(read(live, shotId).find(a => a.id === r.action.id), r)) {
      setExpired(true);
      return;
    }
    live.editShot({ shotId, visualPrompt: r.applied ? r.action.draft : r.appended });
    setReview(r.applied ? null : { ...r, applied: true });
  }

  const stale = expired || (review && !valid(rows.find(a => a.id === review.action.id), review));
  useLayoutEffect(() => { if (stale) setExpired(true); }, [stale]);
  if (!rows.length && !review && !expired) return null;
  const button = "rounded border border-[var(--border-default)] px-2 py-1 hover:bg-[var(--bg-hover)]";
  return (
    <section data-testid="seam-action" className="rounded-md border border-[var(--border-default)] p-2 text-[11px] space-y-2">
      <strong>接缝待办 · 动作原文</strong>
      {stale ? (
        <div role="alert">
          现稿或接缝来源已变化，{review?.applied ? "撤销" : "预览"}已失效。
          <button type="button" className={button} onClick={() => { setReview(null); setExpired(false); }}>重新核对</button>
        </div>
      ) : review ? (
        <div className="space-y-2">
          <p className="break-all text-[var(--text-secondary)]">{review.action.source}</p>
          {review.applied ? (
            <p role="status">已追加至画面描述，接缝待办未变。</p>
          ) : (
            <>
              <p>现稿</p>
              <p className="whitespace-pre-wrap break-words">{review.action.draft || "（空）"}</p>
              <p>将在末尾追加以下原文</p>
              <p data-testid="seam-action-original" className="whitespace-pre-wrap break-words text-[var(--accent-primary)]">{review.action.beat}</p>
            </>
          )}
          <button type="button" className={button} data-testid={review.applied ? "seam-action-undo" : "seam-action-confirm"} onClick={() => commit(review)}>
            {review.applied ? "撤销追加" : "确认追加到画面描述"}
          </button>
          <button type="button" className={button} onClick={() => setReview(null)}>{review.applied ? "完成" : "取消"}</button>
        </div>
      ) : rows.map(row => (
        <div key={row.id} className="space-y-1">
          {row.reason ? <p role="status">{row.reason}，无法追加。</p> : row.included ? <p role="status">现稿已包含这段原文。</p> : (
            <>
              <p className="break-all text-[var(--text-secondary)]">{row.source}</p>
              <p className="line-clamp-2 break-words">{row.beat}</p>
              <button type="button" className={button} data-testid="seam-action-preview" onClick={() =>
                setReview({ action: row, appended: row.draft + (row.draft ? "\n" : "") + row.beat, applied: false })
              }>预览接缝动作</button>
            </>
          )}
        </div>
      ))}
    </section>
  );
}
