import { z } from "zod";
import { resolveActiveVisualTake } from "../../shared/media-selection";
import { hasDynamicPostMotion, motionReviewBasis } from "../../shared/motion-review";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { sha256FileSyncChunked } from "./cas-file";
import type { ProjectStore } from "./project-store";

const Input = z.object({ projectId: z.string().min(1), shotId: z.string().min(1), expectedBasis: z.string().min(1), sourceMotion: z.enum(["unknown", "still", "moving"]), primary: z.enum(["source", "post"]), overlayApproved: z.literal(true) });
export function approveMotionReview(projects: ProjectStore, raw: z.infer<typeof Input>) {
  const input = Input.parse(raw), ws = projects.openProject(input.projectId), shot = ws.shots.find(s => s.id === input.shotId);
  const take = shot && resolveActiveVisualTake(shot, ws.takes);
  if (!shot || !take || take.kind !== "video" || !hasDynamicPostMotion(shot) || !take.mediaSha256) throw new Error("请选择已采用且有摘要的视频及动态后期效果。");
  const basis = motionReviewBasis(shot, take), file = resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
  if (basis !== input.expectedBasis) throw new Error("镜头版本或运动参数已改变，请重新预览后确认。");
  if (!file || sha256FileSyncChunked(file) !== take.mediaSha256) throw new Error("视频文件内容已改变，无法确认叠加。");
  projects.withProjectDb(input.projectId, db => db.transaction(() => {
    const fresh = projects.openProject(input.projectId), current = fresh.shots.find(s => s.id === shot.id), selected = current && resolveActiveVisualTake(current, fresh.takes);
    if (!current || !selected || motionReviewBasis(current, selected) !== basis) throw new Error("镜头版本或运动参数已改变，请重新确认。");
    db.run(`INSERT OR REPLACE INTO shot_motion_reviews (shot_id,project_id,take_id,media_sha256,basis,source_motion,primary_executor,overlay_approved,reviewed_at) VALUES (?,?,?,?,?,?,?,?,?)`, shot.id, input.projectId, take.id, take.mediaSha256, basis, input.sourceMotion, input.primary, 1, new Date().toISOString());
  }));
  return projects.openProject(input.projectId);
}
