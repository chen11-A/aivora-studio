import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { failedDeliveryReview } from "../../shared/media-selection";
import { checkDerivation } from "../../shared/retake-ranking";
import { isEpisodeFrozen } from "../../shared/rework-impact";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { ProjectStore } from "../storage/project-store";
import { resolveConfinedMediaPath } from "./media-protocol";

function canonicalPath(filePath: string): string | null {
  try {
    return realpathSync.native(resolve(filePath));
  } catch {
    return null;
  }
}

// Paper locks carry independent provenance, masks and reading evidence.
// A successful pixel comparison alone cannot renew those approvals.
export function guardSegmentSource(projects: ProjectStore, ws: ProjectWorkspace, shot: Shot, take: Take, file: string, pinned = true) {
  const canonicalFile = canonicalPath(file);
  const sha = sha256FileSyncChunked(file);
  const updatedAt = shot.updatedAt;
  const revision = take.candidateReview?.revision;
  const check = (state: ProjectWorkspace, requireSelection: boolean) => {
    const current = state.shots.find(s => s.id === shot.id && s.episodeId === shot.episodeId);
    const base = state.takes.find(t => t.id === take.id && t.shotId === shot.id && t.kind === "video");
    if (failedDeliveryReview(base)) throw Error("当前底片已退回，请先复审通过或换版，不能沿用其余画面。");
    const confined = base ? resolveConfinedMediaPath(state.dirPath, base.mediaPath) : null;
    if (!current || (requireSelection && (current.selectedVideoTakeId !== take.id || current.updatedAt !== updatedAt)) ||
        !base || base.rejected || base.candidateReview?.revision !== revision || current.locked ||
        state.readOnlyReason || state.archiveRescue || state.project.id !== ws.project.id || state.dirPath !== ws.dirPath ||
        isEpisodeFrozen(state, shot.episodeId) || !canonicalFile || confined !== canonicalFile ||
        (base.mediaSha256 && base.mediaSha256 !== sha) || sha256FileSyncChunked(file) !== sha)
      throw Error("底片已更换、锁定或分集已冻结，请重新核对。");
    checkDerivation(state.takes, base, sha);
    const protectedMedia = projects.withProjectDb(ws.project.id, db =>
      db.get("SELECT 1 FROM take_ink_protection WHERE take_id=? OR media_sha256=? COLLATE NOCASE LIMIT 1", take.id, sha));
    if (base.inkProtection !== undefined || protectedMedia)
      throw Error("普通补拍不能继承纸面或前段保护记录，已停止。请用分镜中的锁定前段补拍，或在未采用的 B 版纸面叠字。");
  };
  check(ws, true);
  // Legacy file-only imports may finish as unselected candidates after a
  // manual switch. Always recheck the original source, never its successor.
  return () => check(projects.openProject(ws.project.id), pinned);
}
