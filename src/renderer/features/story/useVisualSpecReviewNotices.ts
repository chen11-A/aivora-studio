import { useEffect, useMemo, useState } from "react";
import type { ProjectWorkspace } from "@shared/types/domain";
import { getDesktopClient } from "../../lib/desktop-client";
import { isCurrentStudioSession, studioSessionToken } from "../../store/useStudioStore";

const changedEvent = "aivora:visual-spec-changed";

export function notifyVisualSpecChange(projectId: string): void {
  window.dispatchEvent(new CustomEvent(changedEvent, { detail: projectId }));
}

/** 分镜只显示当前选版的复审建议。规范存储独立于工作区，保存后需主动刷新。 */
export function useVisualSpecReviewNotices(workspace: ProjectWorkspace | null, episodeId: string | null) {
  const projectId = workspace?.project.id;
  const session = studioSessionToken();
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; notices: ReadonlyMap<string, string> }>();
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === projectId) setRevision((value) => value + 1);
    };
    window.addEventListener(changedEvent, changed);
    return () => window.removeEventListener(changedEvent, changed);
  }, [projectId]);

  const key = useMemo(() => {
    if (!workspace || !episodeId) return "";
    const shots = workspace.shots.filter((shot) => shot.episodeId === episodeId &&
      (shot.selectedVideoTakeId || shot.selectedImageTakeId));
    if (!shots.length) return "";
    return JSON.stringify([workspace.project.id, session, episodeId, revision,
      shots.map((s) => [s.id, s.sceneId, s.selectedVideoTakeId, s.selectedImageTakeId]),
      workspace.assets.map((a) => [a.id, a.mediaPath, a.mediaSha256, a.updatedAt]),
    ]);
  }, [workspace, episodeId, revision, session]);

  useEffect(() => {
    if (!key || !projectId || !episodeId) return;
    let current = true;
    const refresh = async () => {
      const report = await getDesktopClient().previewVisualSpecImpact({
        projectId, scope: "project", scopeId: projectId, reviewEpisodeId: episodeId,
      });
      if (!current || !isCurrentStudioSession(session, projectId)) return;
      const notices = new Map((report.takeReviewNotices ?? []).map((row) => [row.takeId, row.notice] as const));
      setResult({ key, notices });
    };
    void refresh().catch(() => {
      if (current && isCurrentStudioSession(session, projectId)) setResult(undefined);
    });
    return () => { current = false; };
  }, [key, projectId, episodeId, session]);
  return result?.key === key ? result.notices : undefined;
}
