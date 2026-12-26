import { isEpisodeFrozen } from "../../shared/rework-impact";
import { observationIssue } from "../../shared/observation-check";
import { attemptIssue, checkAttemptFrames } from "../../shared/attempt-review";
import { readFrameClock } from "../media/frame-clock";
import { probeFfmpegStatus } from "../media/ffmpeg-locator";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { legacyFailureMatches, reviewContext } from "../../shared/candidate-review-context";
import { isVideoMediaPath } from "../../shared/media-selection";
import { SaveCandidateReviewSchema, type SaveCandidateReview } from "../../shared/types/candidate-video-review";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { readCandidateVideoReviews } from "./candidate-video-reviews";
import { readShotByIdFromDb } from "./project-reader";
import type { ProjectStore } from "./project-store";

export async function saveReviewedVideo(projects: ProjectStore, raw: SaveCandidateReview) {
  const data = SaveCandidateReviewSchema.parse(raw);
  if (!data.attempts?.some(a => a.outcome === "完成")) return saveCandidateReview(projects,data);
  const ws = projects.openProject(data.projectId);
  const t = ws.takes.find(x => x.shotId === data.shotId && x.id === data.takeId && x.kind === "video" &&
    x.mediaSha256 === data.mediaSha256 && !x.rejected);
  const file = t && resolveConfinedMediaPath(ws.dirPath,t.mediaPath);
  if (!file || !t || hashConfinedFile(ws.dirPath,t.mediaPath) !== data.mediaSha256.toLowerCase())
    throw Error("视频来源已变化，请重选原片。");
  const { ffprobePath } = await probeFfmpegStatus();
  if (!ffprobePath) throw Error("无法核实动作帧。可先记录独立时点，待有 FFprobe 再核完成动作。");
  const clock = await readFrameClock(ffprobePath,file);
  checkAttemptFrames(data.attempts,clock.fps,clock.count);
  if (projects.openProject(data.projectId).dirPath !== ws.dirPath) throw Error("作品目录已变化，请重新审片。");
  return saveCandidateReview(projects,data);
}

export function saveCandidateReview(projects: ProjectStore, raw: SaveCandidateReview) {
  const parsed = SaveCandidateReviewSchema.safeParse(raw);
  if (!parsed.success) throw new Error("审片资料不完整，请重新选择实际视频并逐拍确认。");
  const { projectId, episodeId, shotId, takeId, mediaSha256, expectedRevision,
    stamp, marks, note, screening, legacyFailedAt } = parsed.data;
  const failed = marks.includes("fail");
  if (failed && !note.trim()) throw new Error("请填写未达标动作和修改意见。");
  return projects.withProjectDb(projectId, (db, dir) => db.transaction(() => {
    const shot = readShotByIdFromDb(db, shotId);
    const take = db.get<{ id: string; mediaPath: string; mediaSha256: string; durationSec: number | null; createdAt: string }>(
      `SELECT t.id, t.media_path AS mediaPath, t.media_sha256 AS mediaSha256, t.created_at AS createdAt, t.duration_sec AS durationSec
       FROM takes t JOIN shots s ON s.id=t.shot_id JOIN episodes e ON e.id=s.episode_id
       WHERE t.id=? AND t.kind='video' AND t.rejected=0 AND t.shot_id=? AND e.id=? AND e.project_id=?`,
      takeId, shotId, episodeId, projectId,
    );
    if (!shot || !take || take.mediaSha256 !== mediaSha256 || !isVideoMediaPath(take.mediaPath)) {
      throw new Error("候选视频或所属镜头已变化，请重新选择。");
    }
    if (shot.locked || isEpisodeFrozen(projects.openProject(projectId), episodeId))
      throw new Error("镜头或分集已冻结，审片意见仅供查看。");
    const previous = readCandidateVideoReviews(db, projectId, shotId).get(takeId);
    if ((previous?.revision ?? 0) !== expectedRevision || (legacyFailedAt && previous?.verdict)) {
      throw new Error("此版本已有更新的意见，请重新打开作品后复审。");
    }
    const observations = parsed.data.observations;
    const issue = observationIssue(shot, observations ?? [], failed, take.durationSec);
    if (issue) throw new Error(issue);
    const { attempts, viewing } = parsed.data;
    const bad = attemptIssue(shot, attempts ?? [], failed, take.durationSec, observations);
    if (bad) throw new Error(bad);
    if (legacyFailedAt && (attempts || viewing)) throw new Error("本机旧审片不能新增片段授权。");
    if (viewing) {
      const ids = new Set(viewing.order.map(t => t.takeId));
      if (ids.size !== viewing.order.length || !ids.has(takeId) ||
          new Set(viewing.order.map(t => t.hash.toLowerCase())).size !== ids.size ||
          (viewing.reason === "主动比选" && ids.size !== 2))
        throw new Error("请核对实际观看的候选和顺序。");
      for (const item of viewing.order) {
        const other = db.get<{ media_path: string }>(
          "SELECT media_path FROM takes WHERE shot_id=? AND id=? AND kind='video' AND rejected=0 AND media_sha256=?",
          shotId, item.takeId, item.hash);
        if (!other || hashConfinedFile(dir, other.media_path) !== item.hash.toLowerCase())
          throw new Error("对比对象已变化，请重选同镜版本并确认观看顺序。");
      }
    }
    const verdict = { stamp, marks, note, screening, observations, attempts, viewing, checkedAt: legacyFailedAt ?? new Date().toISOString() };
    if (legacyFailedAt) {
      if (!legacyFailureMatches(take, verdict)) throw new Error("本机审片记录缺少原版失败依据，不能转存。");
    } else {
      const current = reviewContext({ projectId, shot, take });
      if (stamp !== current.stamp || marks.length !== current.beats.length) {
        throw new Error("画面描述、节拍或裁点已变化，请重新审片。");
      }
    }
    let actual;
    try { actual = hashConfinedFile(dir, take.mediaPath); } catch { actual = null; }
    if (actual !== mediaSha256.toLowerCase()) throw new Error("视频内容已变化、缺失或无法核验，未保存审片意见。");
    db.run(
      `INSERT INTO candidate_video_reviews
       (project_id,original_project_id,episode_id,shot_id,take_id,media_sha256,failed,verdict_json)
       VALUES (?,?,?,?,?,?,?,?)`,
      projectId, projectId, episodeId, shotId, takeId, actual, Number(failed), JSON.stringify(verdict),
    );
    db.run("UPDATE projects SET updated_at=? WHERE id=?", new Date().toISOString(), projectId);
    return [...readCandidateVideoReviews(db, projectId, shotId).values()]
      .filter(row => row.mediaSha256.toLowerCase() === actual);
  }));
}
