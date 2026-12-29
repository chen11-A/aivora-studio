import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { checkDerivation, retakeExclusion } from "../../shared/retake-ranking";
import { trialAttempts } from "../../shared/retake-trials";
import type { ActionAttempt } from "../../shared/types/candidate-video-review";
import type { RetakeSource } from "../../shared/retake-window";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { ProjectStore } from "../storage/project-store";
import { resolveConfinedMediaPath } from "./media-protocol";

function sameLocation(left: string, right: string) {
  return path.relative(path.resolve(left), path.resolve(right)) === "";
}

// Old takes can lack digests. Check the stored spelling as well as filesystem
// identity so a broken entry, case alias or hard link cannot become a new input.
function knownVideo(state: ProjectWorkspace, file: string, digest: string) {
  const actual = realpathSync.native(file);
  const info = statSync(actual, { bigint: true });
  return state.takes.some(t => {
    if (t.kind !== "video") return false;
    if (t.mediaSha256?.toLowerCase() === digest || sameLocation(path.resolve(state.dirPath, t.mediaPath), file))
      return true;
    if (t.mediaSha256 && /^[a-f0-9]{64}$/i.test(t.mediaSha256)) return false;
    const existing = resolveConfinedMediaPath(state.dirPath, t.mediaPath);
    if (!existing) return false;
    if (sameLocation(actual, existing)) return true;
    const old = statSync(existing, { bigint: true });
    return info.ino !== 0n && old.ino === info.ino && old.dev === info.dev;
  });
}

function checkExternal(projects: ProjectStore, state: ProjectWorkspace, file: string, digest: string) {
  if (knownVideo(state, file, digest))
    throw Error("文件已在作品内，请从本镜经过逐拍审片的版本中选择。");
  // Keep this check independent of the current take list. Deleting a rejected
  // or protected candidate does not remove the original review or protection.
  if (projects.withProjectDb(state.project.id, db =>
    db.get("SELECT 1 FROM take_ink_protection WHERE media_sha256=? COLLATE NOCASE LIMIT 1", digest) ||
    db.get("SELECT 1 FROM candidate_video_reviews WHERE project_id=? AND media_sha256=? COLLATE NOCASE AND failed=1 LIMIT 1",
      state.project.id, digest)))
    throw Error("此文件有保护或退回记录，请先作为本镜候选重新核对来源和审片，不能直接作为外部补片。");
}

export function bindRetakeSource(projects: ProjectStore, ws: ProjectWorkspace, shot: Shot, base: Take,
  pick: { source: RetakeSource } | { file: string }, trial?: ActionAttempt) {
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
    if (!current || state.project.id !== projectId || state.dirPath !== dirPath || current.updatedAt !== shot.updatedAt ||
        current.selectedVideoTakeId !== base.id || state.readOnlyReason || state.archiveRescue)
      throw Error("目标已变化或当前工程只读，未使用补片。");
    if (trial && !source) throw Error("试排须绑定本镜已核实的动作版本。");
    if (!source) {
      checkExternal(projects, state, file, digest);
      return;
    }
    if (projects.withProjectDb(projectId, db =>
      db.get("SELECT 1 FROM take_ink_protection WHERE take_id=? OR media_sha256=? COLLATE NOCASE LIMIT 1", source.takeId, digest)))
      throw Error("该补片带纸面或前段保护，不能用于通用选段。");
    const t = state.takes.find(item => item.id === source.takeId);
    if (source.confirmedLocalUse !== true || !t || source.sha !== digest ||
        t.mediaSha256?.toLowerCase() !== digest || t.candidateReview?.revision !== source.revision ||
        resolveConfinedMediaPath(state.dirPath, t.mediaPath) !== file)
      throw Error("补片权限、内容或审片版本已变，请重新核对。");
    checkDerivation(state.takes, t, digest);
    if (trial) {
      const { list } = trialAttempts(projectId, current, t, base);
      const reviewed = list.find(a => a.id === trial.id);
      if (!reviewed || JSON.stringify(reviewed) !== JSON.stringify(trial))
        throw Error("动作复审或单独许可已变，请重新试排。");
      return;
    }
    const issue = retakeExclusion(projectId, current, t, base);
    if (issue) throw Error(issue);
  };
  verify();
  return { file, digest, verify, source, version: candidate?.versionNumber, trial };
}

// Recheck previously reviewed footage even on the legacy raw-file entry point.
export function guardLegacyPatch(projects: ProjectStore, ws: ProjectWorkspace, file: string) {
  const digest = sha256FileSyncChunked(file);
  const verify = () => {
    const state = projects.openProject(ws.project.id);
    if (state.dirPath !== ws.dirPath || state.project.id !== ws.project.id || state.readOnlyReason || state.archiveRescue ||
        sha256FileSyncChunked(file) !== digest) throw Error("补片内容或作品状态已变，未保存。");
    checkExternal(projects, state, file, digest);
  };
  verify();
  return { replacementAbsPath: file, expectedPatchSha: digest, verify, origin: undefined, evidence: "" };
}
