import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { detectFirstFrameCriticalChecks, type FirstFrameCriticalKind } from "../../shared/first-frame-critical";
import { resolveConfirmedFirstFrameTake } from "../../shared/media-selection";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import type { ProjectStore } from "../storage/project-store";

function reviewInputs(ws: ProjectWorkspace, shot: Shot): { conditions: FirstFrameCriticalKind[]; digest: string | null; mediaPath?: string } {
  const episode = ws.episodes.find((item) => item.id === shot.episodeId);
  const conditions = detectFirstFrameCriticalChecks(shot, episode);
  if (!conditions.length) return { conditions, digest: null };
  const take = resolveConfirmedFirstFrameTake(shot, ws.takes);
  const file = take?.mediaPath && resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
  if (!take || !file) return { conditions, digest: null };
  try {
    const mediaDigest = createHash("sha256").update(readFileSync(file)).digest("hex");
    const digest = createHash("sha256").update(JSON.stringify({ projectId: ws.project.id, shotId: shot.id, episodeId: shot.episodeId,
      prompt: shot.visualPrompt, sourceSpan: shot.sourceSpan, scriptText: episode?.scriptText ?? "", takeId: take.id, mediaDigest, conditions })).digest("hex");
    return { conditions, digest, mediaPath: take.mediaPath };
  } catch { return { conditions, digest: null }; }
}

export function firstFrameCriticalBlock(ws: ProjectWorkspace, shot: Shot): string | null {
  const { conditions, digest } = reviewInputs(ws, shot);
  if (!conditions.length) return null;
  if (!digest) return "首帧关键条件待核：请先采用可读取的首帧并逐项确认。";
  return ws.firstFrameCriticalReviews?.[shot.id] === digest ? null : "首帧关键条件待核：请逐项检查门、手和铃的位置后再生成视频。";
}

export function prepareFirstFrameCriticalReview(projects: ProjectStore, projectId: string, shotId: string) {
  const ws = projects.openProject(projectId), shot = ws.shots.find((item) => item.id === shotId);
  if (!shot) return { ok: false, conditions: [] as FirstFrameCriticalKind[], digest: null, message: "镜头不存在" };
  const result = reviewInputs(ws, shot);
  return { ok: Boolean(result.conditions.length && result.digest), ...result, message: result.digest ? "请检查列出的关键条件。" : "暂无可核验的首帧或明确关键条件。" };
}

export function confirmFirstFrameCriticalReview(projects: ProjectStore, projectId: string, shotId: string, acknowledged: FirstFrameCriticalKind[], expectedDigest: string): { ok: boolean; message: string } {
  if (typeof projectId !== "string" || typeof shotId !== "string" || !Array.isArray(acknowledged) || acknowledged.some((item) => !["door_closed", "hand_contact", "bell_attachment"].includes(item)))
    return { ok: false, message: "关键条件核对参数无效" };
  const ws = projects.openProject(projectId), shot = ws.shots.find((item) => item.id === shotId);
  if (!shot) return { ok: false, message: "镜头不存在" };
  const { conditions, digest } = reviewInputs(ws, shot);
  if (!conditions.length || !digest || digest !== expectedDigest || conditions.some((condition) => !acknowledged.includes(condition))) return { ok: false, message: "首帧或条件已变化，或尚未逐项确认；请重新打开核验。" };
  projects.withProjectDb(projectId, (db) => db.run(`INSERT INTO first_frame_critical_reviews (shot_id, input_digest, conditions_json, confirmed_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(shot_id) DO UPDATE SET input_digest=excluded.input_digest, conditions_json=excluded.conditions_json, confirmed_at=excluded.confirmed_at`,
  shotId, digest, JSON.stringify(conditions), new Date().toISOString()));
  return { ok: true, message: "已记录本首帧的关键条件核对，输入变更后需重新核对。" };
}
