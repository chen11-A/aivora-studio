import { resolvePreviewVisualTake } from "@shared/media-selection";
import { makeTimedVisualReview, timedVisualEventKey, type TimedVisualEvent } from "@shared/timed-visual-review";
import type { Shot } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { captureWorkspaceReply } from "../../store/studio-session";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

export function TimedVisualReviewButton({ shot, event }: { shot: Shot; event: TimedVisualEvent }) {
  const workspace = useStudioStore(s => s.workspace);
  const take = workspace && resolvePreviewVisualTake(shot, workspace.takes);
  if (!workspace || take?.kind !== "video") return null;
  const expected = makeTimedVisualReview(shot, take, event);
  const eventKey = timedVisualEventKey(shot.id, event);
  const projectId = workspace.project.id;
  const reply = captureWorkspaceReply();
  const confirm = async () => {
    const { showToast } = useStudioStore.getState();
    try {
      if (!await flushPendingSaves()) return showToast("请先保存当前修改，再确认时码。");
      if (!reply.active() || useStudioStore.getState().activeEpisodeId !== shot.episodeId) return;
      const res = await getDesktopClient().confirmTimedVisualReview({ projectId, shotId: shot.id, eventKey, expected });
      if (reply.active()) showToast(res.message);
    } catch (error) {
      if (reply.active()) showToast(error instanceof Error ? error.message : "时码复核未保存");
    }
  };
  return <button type="button" disabled={!take.mediaSha256} onClick={() => void confirm()}>
    {!take.mediaSha256 ? "素材缺摘要，请重新导入" : "id" in event ? "确认音效时码" : "确认包装时码"}
  </button>;
}
