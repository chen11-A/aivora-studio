import { useEffect, useState } from "react";
import { previewTimelineSnapshotKey, type EpisodePreviewTimeline } from "@shared/preview-timeline";
import type { ProjectWorkspace } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { flushPendingSaves, useStudioStore } from "../../store/useStudioStore";

export function useFinalizedPreviewTimeline(workspace: ProjectWorkspace | null, episodeId: string) {
  const key = workspace ? previewTimelineSnapshotKey(workspace, episodeId) : "";
  const projectId = workspace?.project.id ?? "";
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; timeline?: EpisodePreviewTimeline; error?: string } | null>(null);
  useEffect(() => {
    if (!projectId || !episodeId) return;
    let cancelled = false;
    void (async () => {
      try {
        if (!await flushPendingSaves()) throw new Error("保存失败，无法同步最终预览时间轴");
        if (cancelled) return;
        const latestWs = useStudioStore.getState().workspace;
        if (latestWs && latestWs.project.id === projectId && previewTimelineSnapshotKey(latestWs, episodeId) !== key) return;
        const res = await getDesktopClient().getEpisodePreviewTimeline({ projectId, episodeId });
        if (cancelled) return;
        if (!res.ok) throw new Error(res.message);
        if (res.timeline.snapshotKey !== key) throw new Error("剪辑仍在保存，请等待保存完成后重试预览");
        setResult({ key, timeline: res.timeline });
      } catch (error) {
        if (!cancelled) setResult({ key, error: error instanceof Error ? error.message : String(error) });
      }
    })();
    return () => { cancelled = true; };
  }, [projectId, episodeId, key, attempt]);
  const sameEpisodeTimeline =
    result?.timeline &&
    result.timeline.projectId === projectId &&
    result.timeline.episodeId === episodeId
      ? result.timeline
      : null;
  const currentError = result?.key === key ? result.error : undefined;
  const synced = result?.key === key && Boolean(result.timeline);
  // Keep the same episode's last verified timeline mounted during a transient edit resync (no 0-clip flash),
  // while disabling playback until `synced` and clearing immediately on project/episode switch or error.
  return {
    retry: () => { if (!result?.timeline) setResult(null); setAttempt((n) => n + 1); },
    timeline: currentError ? null : (result?.key === key ? result.timeline ?? null : sameEpisodeTimeline),
    synced,
    error: currentError,
  };
}
