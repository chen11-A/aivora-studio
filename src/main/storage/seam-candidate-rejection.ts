import type { AdoptSeamCandidateResult, RejectSeamCandidateInput, SeamContinuationCandidate } from "../../shared/types/seam-continuation";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { sha256FileSyncChunked } from "./cas-file";
import type { ProjectStore } from "./project-store";

type StoredSeam = { seamContinuations?: SeamContinuationCandidate[] };

/** Rejection is project-wide by content, so protect selected copies in other
 * episodes as well. Never delete media or rewrite unrelated candidate metadata. */
export function rejectSeamCandidate(
  { projects }: { projects: ProjectStore },
  input: RejectSeamCandidateInput,
): AdoptSeamCandidateResult {
  const { projectId, episodeId, nextShotId, candidateId } = input;
  try {
    return projects.withProjectDb(projectId, (db, dir) => db.transaction(() => {
      const ws = projects.openProject(projectId);
      const next = ws.shots.find(s => s.id === nextShotId && s.episodeId === episodeId);
      const candidate = (next?.seamState?.seamContinuations ?? next?.performanceSheet?.seamContinuations)
        ?.find(c => c.id === candidateId);
      if (!candidate || candidate.nextShotId !== nextShotId ||
          !ws.shots.some(s => s.id === candidate.prevShotId && s.episodeId === episodeId)) {
        throw new Error("接缝候选不存在或分集不匹配。");
      }
      if (candidate.status === "adopted") throw new Error("请先撤销采用，再拒绝候选。");
      if (candidate.status !== "returned_candidate" || !candidate.mediaPath || !candidate.mediaSha256) {
        throw new Error("只能拒绝已回流且尚未采用的候选。");
      }
      const file = resolveConfinedMediaPath(dir, candidate.mediaPath);
      if (!file || sha256FileSyncChunked(file) !== candidate.mediaSha256) throw new Error("候选文件已变化，请重新核对。");
      const target = candidate.placement === "replace_prev" ? candidate.prevShotId : nextShotId;
      const copies = ws.takes.filter(t => t.kind === "video" &&
        (t.mediaSha256 === candidate.mediaSha256 || t.mediaPath === candidate.mediaPath));
      if (candidate.candidateTakeId && !copies.some(t => t.id === candidate.candidateTakeId && t.shotId === target &&
          t.mediaPath === candidate.mediaPath && t.mediaSha256 === candidate.mediaSha256)) {
        throw new Error("候选关联版本与当前镜头不匹配。");
      }
      const ids = new Set(copies.map(t => t.id));
      if (copies.some(t => t.isSelected) || ws.shots.some(s =>
        (s.selectedVideoTakeId && ids.has(s.selectedVideoTakeId)) ||
        (s.preservedNativeAudio?.sourceTakeId && ids.has(s.preservedNativeAudio.sourceTakeId)) ||
        (s.seamState?.seamContinuations ?? s.performanceSheet?.seamContinuations ?? []).some(c =>
          c.status === "adopted" && c.mediaSha256 === candidate.mediaSha256))) {
        throw new Error("同内容版本正在使用，请先撤销采用或解除原声关联。");
      }
      const record = db.get<{ performance_sheet_json: string | null; seam_state_json: string | null }>(
        "SELECT performance_sheet_json, seam_state_json FROM shots WHERE id=? AND episode_id=?", nextShotId, episodeId);
      if (!record) throw new Error("接缝后镜已变化。");
      const now = new Date().toISOString();
      function rewrite(raw: string | null) {
        if (!raw) return raw;
        const data = JSON.parse(raw) as StoredSeam | null;
        const found = data?.seamContinuations?.find(c => c.id === candidateId);
        if (!found) return raw;
        if (found.status !== "returned_candidate" || found.mediaSha256 !== candidate?.mediaSha256) {
          throw new Error("接缝记录有冲突，请刷新后重试。");
        }
        found.status = "discarded";
        found.updatedAt = now;
        return JSON.stringify(data);
      }
      for (const id of ids) db.run("UPDATE takes SET rejected=1 WHERE id=?", id);
      db.run("UPDATE shots SET performance_sheet_json=?, seam_state_json=?, updated_at=? WHERE id=? AND episode_id=?",
        rewrite(record.performance_sheet_json), rewrite(record.seam_state_json), now, nextShotId, episodeId);
      return { ok: true, workspace: projects.openProject(projectId), message: "已拒绝接缝候选及同内容版本，文件与历史已保留。" };
    }));
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "拒绝候选失败。" };
  }
}
