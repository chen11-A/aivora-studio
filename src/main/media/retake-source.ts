import { retakeExclusion } from "../../shared/retake-ranking";
import type { RetakeSource } from "../../shared/retake-window";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { ProjectStore } from "../storage/project-store";
import { resolveConfinedMediaPath } from "./media-protocol";

export function bindRetakeSource(projects: ProjectStore, ws: ProjectWorkspace, shot: Shot, base: Take,
  pick: { source: RetakeSource } | { file: string }) {
  const source = "source" in pick ? pick.source : undefined;
  const candidate = source && ws.takes.find(t => t.id === source.takeId && t.shotId === shot.id);
  const file = "file" in pick ? pick.file :
    candidate && resolveConfinedMediaPath(ws.dirPath, candidate.mediaPath);
  if (!file) throw Error("未找到本镜补片。");
  const digest = sha256FileSyncChunked(file);
  const { dirPath, project: { id: projectId } } = ws;
  const verify = () => {
    const state = projects.openProject(projectId);
    const current = state.shots.find(s => s.id === shot.id && s.episodeId === shot.episodeId);
    if (!current || state.dirPath !== dirPath || current.updatedAt !== shot.updatedAt ||
        current.selectedVideoTakeId !== base.id || state.readOnlyReason || state.archiveRescue)
      throw Error("目标已变化或当前工程只读，未使用补片。");
    if (projects.withProjectDb(projectId, db =>
      db.get("SELECT 1 FROM take_ink_protection WHERE media_sha256=? LIMIT 1", digest)))
      throw Error("该补片带纸面或前段保护，不能用于通用选段。");
    if (!source) {
      if (state.takes.some(t => t.kind === "video" && t.mediaSha256?.toLowerCase() === digest))
        throw Error("文件已在作品内，请从本镜经过逐拍审片的版本中选择。");
      return;
    }
    const t = state.takes.find(item => item.id === source.takeId);
    if (source.confirmedLocalUse !== true || !t || source.sha !== digest ||
        t.mediaSha256?.toLowerCase() !== digest || t.candidateReview?.revision !== source.revision ||
        resolveConfinedMediaPath(state.dirPath, t.mediaPath) !== file)
      throw Error("补片权限、内容或审片版本已变，请重新核对。");
    const issue = retakeExclusion(projectId, current, t, base);
    if (issue) throw Error(issue);
  };
  verify();
  return { file, digest, verify, source, version: candidate?.versionNumber };
}

// Recheck previously reviewed footage even on the legacy raw-file entry point.
export function guardLegacyPatch(ws: ProjectWorkspace, file: string) {
  const digest = sha256FileSyncChunked(file);
  if (ws.takes.some(t => t.kind === "video" && (t.mediaSha256?.toLowerCase() === digest ||
      (!t.mediaSha256 && (t.rejected || t.inkProtection !== undefined || t.candidateReview?.blocked) &&
       resolveConfinedMediaPath(ws.dirPath, t.mediaPath) === file))))
    throw Error("作品内已有此文件，请从本镜的补片选窗入口核对来源。");
  return { replacementAbsPath: file, expectedPatchSha: digest, verify: undefined, evidence: "" };
}
