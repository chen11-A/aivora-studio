import { useState } from "react";
import { isEpisodeFrozen } from "@shared/rework-impact";
import type { ProjectWorkspace, Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { captureWorkspaceReply, cleanIpcError } from "../../store/studio-session";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

export function EndFrameChoices({ ws, shot }: { ws: ProjectWorkspace; shot: Shot }) {
  const [busy, setBusy] = useState(false);
  const frames = ws.endFrameCandidates?.filter(f => f.shotId === shot.id && f.episodeId === shot.episodeId);
  if (!frames?.length) return null;
  const client = getDesktopClient();
  const projectId = ws.project.id;
  const frozen = !!ws.readOnlyReason || shot.locked || isEpisodeFrozen(ws, shot.episodeId);
  async function adopt(sha: string) {
    const reply = captureWorkspaceReply();
    setBusy(true);
    try {
      if (!await flushPendingSaves() || !reply.active()) return;
      const studio = useStudioStore.getState();
      if (studio.activeEpisodeId !== shot.episodeId || studio.activeShotId !== shot.id) return;
      const updated = await client.applyEndFrame({ projectId, episodeId: shot.episodeId, shotId: shot.id, sha,
        expectedUpdatedAt: shot.updatedAt, previous: shot.endFrameMediaPath ?? null, mode: shot.videoGenMode ?? "first_frame" });
      if (reply.apply(updated)) studio.showToast("已绑定目标尾帧，请复核表演单与首尾关系。");
    } catch (error) {
      if (reply.active()) useStudioStore.getState().showToast(cleanIpcError(error, "采用失败，请刷新重试。"));
    } finally { setBusy(false); }
  }
  return <div className="text-xs space-y-1">
    <p>尾帧候选 · {frozen ? "已冻结，仅供审看" : "采用后切换至首尾帧桥接，保留首帧和原选版"}</p>
    <div className="flex gap-2 overflow-x-auto">
      {frames.map(frame => {
        const active = shot.endFrameMediaPath === frame.mediaPath && shot.videoGenMode === "first_last";
        return <button type="button" key={frame.mediaSha256} disabled={busy || frozen || active}
          onClick={() => void adopt(frame.mediaSha256)} className="shrink-0 text-left disabled:opacity-60">
          <img loading="lazy" src={client.mediaUrl(projectId, frame.mediaPath)} alt="尾帧候选" className="h-20 w-24 object-contain" />
          {active ? "当前尾帧" : "选作尾帧"}
        </button>;
      })}
    </div>
  </div>;
}
