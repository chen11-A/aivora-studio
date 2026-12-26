import { isEpisodeFrozen } from "../../shared/rework-impact";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { retainEndFrame } from "./end-frame-candidates";
import { readWorkspaceFromDb } from "./project-reader";
import { updateShotInDb } from "./shot-mutations";
import type { ProjectStore } from "./project-store";

export type EndFrameChoice = {
  projectId: string; episodeId: string; shotId: string; sha: string;
  expectedUpdatedAt: string; previous: string | null; mode: string;
};

export function applyEndFrame(projects: ProjectStore, input: EndFrameChoice) {
  const { projectId, shotId, episodeId } = input;
  projects.withProjectDb(projectId, (db, dir) => db.transaction(() => {
    const ws = readWorkspaceFromDb(db, projectId, dir);
    const shot = ws.shots.find(s => s.id === shotId && s.episodeId === episodeId);
    if (!shot || shot.updatedAt !== input.expectedUpdatedAt ||
        (shot.endFrameMediaPath ?? null) !== input.previous || (shot.videoGenMode ?? "first_frame") !== input.mode)
      throw new Error("镜头、尾图或模式已变化，请刷新候选。");
    if (shot.locked || isEpisodeFrozen(ws, episodeId)) throw new Error("锁镜或冻结分集不能改用尾帧。");
    const target = ws.endFrameCandidates?.find(c => c.shotId === shotId && c.episodeId === episodeId && c.mediaSha256 === input.sha);
    if (!target || hashConfinedFile(dir, target.mediaPath) !== target.mediaSha256)
      throw new Error("尾帧候选已变化，请重新导入。");
    if (shot.endFrameMediaPath && shot.endFrameMediaPath !== target.mediaPath) {
      const sha = hashConfinedFile(dir, shot.endFrameMediaPath);
      if (!sha) throw new Error("原尾图丢失，请先恢复或明确清除旧绑定。");
      retainEndFrame(db, shotId, { mediaPath: shot.endFrameMediaPath, mediaSha256: sha });
    }
    updateShotInDb(db, { projectId, shotId, endFrameMediaPath: target.mediaPath, videoGenMode: "first_last" });
  }));
  return projects.openProject(projectId);
}
