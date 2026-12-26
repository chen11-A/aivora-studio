import { useMemo, useState } from "react";
import { previewTimelineSnapshotKey } from "@shared/preview-timeline";
import { analyzeShotReworkImpact, isEpisodeFrozen } from "@shared/rework-impact";
import type { Shot, Take } from "@shared/types/domain";
import type { PreviewSeamCandidateResult } from "@shared/types/seam-continuation";
import { getDesktopClient } from "../../lib/desktop-client";
import { captureWorkspaceReply, cleanIpcError } from "../../store/studio-session";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";
import { SeamSynchronizedCompare } from "../editor/SeamSynchronizedCompare";

type Props = { projectId: string; shot: Shot; take: Take };

export function useCandidateActions(projectId: string, shot: Shot) {
  const ws = useStudioStore(s => s.workspace);
  const toast = useStudioStore(s => s.showToast);
  const [busy, setBusy] = useState(false);
  const snapshot = useMemo(() => ws && ws.project.id === projectId &&
    ws.shots.some(s => s.episodeId === shot.episodeId && s.id === shot.id)
    ? previewTimelineSnapshotKey(ws, shot.episodeId) : "", [ws, projectId, shot.episodeId, shot.id]);
  const frozen = !ws || !snapshot || !!shot.locked || isEpisodeFrozen(ws, shot.episodeId);
  const impact = useMemo(() => ws && snapshot ? analyzeShotReworkImpact(ws, shot.id) : null, [ws, snapshot, shot.id]);

  async function toggle(take: Take) {
    if (busy || frozen || take.shotId !== shot.id) return;
    const reply = captureWorkspaceReply();
    setBusy(true);
    try {
      if (!await flushPendingSaves()) throw new Error("请先保存镜头。");
      if (!reply.active()) return;
      const res = await getDesktopClient().updateTakeMeta({
        projectId, takeId: take.id, rejected: !take.rejected,
        decision: { shotId: shot.id, episodeId: shot.episodeId, expectedTimeline: snapshot },
      });
      if (!reply.active()) return;
      if (res.ok && res.workspace) reply.apply(res.workspace);
      toast(res.message);
    } catch (error) {
      if (reply.active()) toast(cleanIpcError(error, "无法修改候选。"));
    } finally { setBusy(false); }
  }
  return { impact, busy, frozen, toggle, snapshot };
}

/** Compare the two actual rendered episodes without a paid assistant request or swapping takes. */
export function CandidateEpisodeComparison({ projectId, shot, take, snapshot, pause }: Props & {
  snapshot: string; pause: () => void;
}) {
  const [preview, setPreview] = useState<PreviewSeamCandidateResult>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [subtitleWarning, setSubtitleWarning] = useState(false);
  async function compare() {
    if (!snapshot || busy) return;
    const reply = captureWorkspaceReply();
    pause();
    setError("");
    setBusy(true);
    try {
      if (!await flushPendingSaves()) throw new Error("请先保存镜头。");
      if (!reply.active()) return;
      const result = await getDesktopClient().directorAcceptShotAssistantProposalV33({
        operation: "preview_candidate", projectId, shotId: shot.id, episodeId: shot.episodeId,
        turnId: "", candidateId: take.id, expectedTimeline: snapshot,
      });
      if (!reply.active()) return;
      if (!result.ok || !result.preview?.ok) throw new Error(result.message);
      pause();
      setSubtitleWarning("candidateSubtitleTrackPaused" in result.preview && !!result.preview.candidateSubtitleTrackPaused);
      setPreview(result.preview);
    } catch (e) {
      if (reply.active()) setError(cleanIpcError(e, "未能生成整场对比。"));
    } finally { setBusy(false); }
  }
  return <section className="space-y-2 text-xs">
    <button type="button" className="btn-secondary" disabled={!snapshot || busy} data-testid="candidate-episode-compare"
      onClick={() => preview ? setPreview(undefined) : void compare()}>
      {busy ? "正在本地合成两版整场…" : preview ? "关闭整场对比" : "当前采用版与 B 版整场对比"}
    </button>
    <span className="ml-2">B 仅替换本镜画面，共用当前整场混音。无联网费用，选版不变。</span>
    {error && <p role="alert">{error}</p>}
    {preview && subtitleWarning && <p role="alert">原片或候选的字幕已过期，此次对比不能确认字幕。</p>}
    {preview && <SeamSynchronizedCompare scope="episode" preview={preview} projectId={projectId} candidateId={take.id} />}
  </section>;
}
