import { isEpisodeFrozen } from "../../shared/rework-impact";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { ProjectStore } from "../storage/project-store";
import { resolveConfinedMediaPath } from "./media-protocol";

// Paper locks carry independent provenance, masks and reading evidence.
// A successful pixel comparison alone cannot renew those approvals.
export function guardSegmentSource(projects: ProjectStore, ws: ProjectWorkspace, shot: Shot, take: Take, file: string, pinned = false) {
  const sha = sha256FileSyncChunked(file);
  const check = (state: ProjectWorkspace) => {
    const current = state.shots.find(s => s.id === shot.id && s.episodeId === shot.episodeId);
    const base = state.takes.find(t => t.id === take.id && t.shotId === shot.id && t.kind === "video");
    if (!current || (pinned && (current.selectedVideoTakeId !== take.id || current.updatedAt !== shot.updatedAt)) ||
        !base || base.rejected || current.locked || state.dirPath !== ws.dirPath ||
        isEpisodeFrozen(state, shot.episodeId) || resolveConfinedMediaPath(state.dirPath,base.mediaPath) !== file ||
        (base.mediaSha256 && base.mediaSha256 !== sha) || sha256FileSyncChunked(file) !== sha)
      throw Error("底片已更换、锁定或分集已冻结，请重新核对。");
    const protectedMedia = projects.withProjectDb(ws.project.id, db =>
      db.get("SELECT 1 FROM take_ink_protection WHERE take_id=? OR media_sha256=? LIMIT 1", take.id, sha));
    if (base.inkProtection !== undefined || protectedMedia)
      throw Error("普通补拍不能继承纸面或前段保护记录，已停止。请用分镜中的锁定前段补拍，或在未采用的 B 版纸面叠字。");
  };
  check(ws);
  return () => check(projects.openProject(ws.project.id));
}
