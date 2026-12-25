import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { resolvePreviewVisualTake } from "../../shared/media-selection";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import type { ShotFeedback, ShotFeedbackInput } from "../../shared/types/shot-feedback";
import type { ProjectStore } from "./project-store";

export async function saveShotFeedback(projects: ProjectStore, input: ShotFeedbackInput): Promise<ShotFeedback> {
  const text = input.text?.trim();
  if (!text || text.length > 4000) throw new Error("请输入不超过 4000 字的镜头意见。");
  for (const time of [input.episodeTimeSec, input.sourceTimeSec]) if (time !== null && (!Number.isFinite(time) || time < 0)) throw new Error("意见时间无效。");
  const workspace = projects.openProject(input.projectId);
  const shot = workspace.shots.find((s) => s.id === input.shotId);
  if (!shot) throw new Error("镜头不存在。");
  const shots = workspace.shots.filter((s) => s.episodeId === shot.episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  const index = shots.findIndex((s) => s.id === shot.id);
  const take = resolvePreviewVisualTake(shot, workspace.takes);
  const episodeDigest = previewTimelineSnapshotKey(workspace, shot.episodeId);
  if (input.expectedEpisodeDigest !== episodeDigest || input.expectedTakeId !== (take?.id ?? null)) throw new Error("镜头或分集版本已变化，请重新定位并填写意见。");
  let actualMediaSha256: string | null = null;
  if (take) {
    const mediaPath = resolveConfinedMediaPath(workspace.dirPath, take.mediaPath);
    if (mediaPath) {
      try { const hash = createHash("sha256"); for await (const chunk of createReadStream(mediaPath)) hash.update(chunk); actualMediaSha256 = hash.digest("hex"); } catch { /* missing or unreadable source remains unknown */ }
    }
  }
  if (take?.mediaSha256 && actualMediaSha256 !== take.mediaSha256) throw new Error("画面素材已变化或不可读取，请重新检查后记录意见。");
  const latest = projects.openProject(input.projectId);
  if (previewTimelineSnapshotKey(latest, shot.episodeId) !== episodeDigest) throw new Error("镜头或分集版本已变化，请重新定位并填写意见。");
  const record: ShotFeedback = { expectedEpisodeDigest: input.expectedEpisodeDigest, expectedTakeId: input.expectedTakeId, projectId: input.projectId, shotId: shot.id, text, episodeTimeSec: input.episodeTimeSec, sourceTimeSec: input.sourceTimeSec,
    id: `feedback_${randomUUID()}`, episodeId: shot.episodeId, takeId: take?.id ?? null, mediaSha256: actualMediaSha256,
    previousShotId: shots[index - 1]?.id ?? null, nextShotId: shots[index + 1]?.id ?? null,
    episodeDigest, createdAt: new Date().toISOString() };
  projects.withProjectDb(input.projectId, (db) => db.run("INSERT INTO shot_feedback (id, project_id, shot_id, episode_id, record_json, created_at) VALUES (?, ?, ?, ?, ?, ?)", record.id, record.projectId, record.shotId, record.episodeId, JSON.stringify(record), record.createdAt));
  return record;
}

export function listShotFeedback(projects: ProjectStore, projectId: string, shotId: string): ShotFeedback[] {
  return projects.withProjectDb(projectId, (db) => db.all<{ record_json: string }>("SELECT record_json FROM shot_feedback WHERE project_id = ? AND shot_id = ? ORDER BY created_at, id", projectId, shotId).map((row) => ({ ...JSON.parse(row.record_json) as ShotFeedback, projectId })));
}
