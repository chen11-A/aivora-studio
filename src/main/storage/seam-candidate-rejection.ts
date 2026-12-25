import type { ProjectStore } from "./project-store";

export function rejectSeamCandidate(projects: ProjectStore, input: { projectId: string; episodeId: string; nextShotId: string; candidateId: string }) {
  projects.withProjectDb(input.projectId, (db) => db.transaction(() => {
    const row = db.get<{ performance_sheet_json: string | null; seam_state_json: string | null }>("SELECT performance_sheet_json, seam_state_json FROM shots WHERE id = ? AND episode_id = ?", input.nextShotId, input.episodeId);
    if (!row) throw new Error("接缝后镜不存在。");
    let found = false, takeId: string | null = null, mediaSha: string | null = null;
    const rewrite = (raw: string | null) => {
      if (!raw) return raw;
      const object = JSON.parse(raw) as { seamContinuations?: Array<Record<string, unknown>> };
      object.seamContinuations = object.seamContinuations?.map((candidate) => {
        if (candidate.id !== input.candidateId) return candidate;
        if (candidate.status === "adopted") throw new Error("请先撤销采用，再拒绝候选。");
        found = true; takeId = typeof candidate.candidateTakeId === "string" ? candidate.candidateTakeId : takeId;
        mediaSha = typeof candidate.mediaSha256 === "string" ? candidate.mediaSha256 : mediaSha;
        return { ...candidate, status: "discarded", updatedAt: new Date().toISOString() };
      });
      return JSON.stringify(object);
    };
    const sheet = rewrite(row.performance_sheet_json), seam = rewrite(row.seam_state_json);
    if (!found) throw new Error("候选不存在。");
    const matching = db.all<{ id: string }>("SELECT id FROM takes WHERE id = ? OR (media_sha256 = ? AND media_sha256 IS NOT NULL)", takeId, mediaSha);
    for (const take of matching) {
      const selected = db.get<{ id: string }>("SELECT id FROM shots WHERE selected_video_take_id = ? OR selected_image_take_id = ? OR selected_speech_take_id = ?", take.id, take.id, take.id);
      if (selected) throw new Error("候选当前已采用，请先撤销采用。");
      db.run("UPDATE takes SET rejected = 1 WHERE id = ?", take.id);
    }
    db.run("UPDATE shots SET performance_sheet_json = ?, seam_state_json = ?, updated_at = ? WHERE id = ?", sheet, seam, new Date().toISOString(), input.nextShotId);
  }));
  return { ok: true, workspace: projects.openProject(input.projectId), message: "已拒绝候选并保留本地历史；不能采用或自动选作画面。" };
}
