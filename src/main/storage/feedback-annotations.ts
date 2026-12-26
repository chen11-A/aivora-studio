import { randomUUID } from "node:crypto";
import type { ShotFeedback, ShotFeedbackAnnotation, ShotFeedbackStatus } from "../../shared/types/shot-feedback";
import type { ProjectStore } from "./project-store";

export function sanitizeAnnotations(raw: ShotFeedbackAnnotation[] | undefined): ShotFeedbackAnnotation[] | undefined {
  if (raw !== undefined && !Array.isArray(raw)) throw new Error("标注格式无效。");
  if (!raw || raw.length === 0) return undefined;
  if (raw.length > 12) throw new Error("单条意见最多支持 12 个画框/点位标注。");
  return raw.map((item, idx) => {
    if (item.kind !== "rect" && item.kind !== "pin") {
      throw new Error("画框标注类型无效。");
    }
    const { x, y } = item;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
      throw new Error("画框标注坐标超出 0–1 归一化范围。");
    }
    const label = (item.label ?? "").trim().slice(0, 120) || `标注 ${idx + 1}`;
    const id = (item.id ?? "").trim().slice(0, 64) || `ann_${randomUUID().slice(0, 8)}`;
    if (item.kind === "rect") {
      const w = item.w;
      const h = item.h;
      if (
        typeof w !== "number" ||
        typeof h !== "number" ||
        !Number.isFinite(w) ||
        !Number.isFinite(h) ||
        w < 0.0001 || x >= 1 ||
        h < 0.0001 || y >= 1 ||
        x + w > 1.000001 ||
        y + h > 1.000001
      ) {
        throw new Error("矩形画框尺寸超出画面范围。");
      }
      return {
        id,
        kind: "rect",
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        w: Number(Math.min(1 - x, w).toFixed(4)),
        h: Number(Math.min(1 - y, h).toFixed(4)),
        label,
      };
    }
    return {
      id,
      kind: "pin",
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      label,
    };
  });
}

export function listEpisodeShotFeedback(projects: ProjectStore, projectId: string, episodeId: string): ShotFeedback[] {
  return projects.withProjectDb(projectId, (db) =>
    db
      .all<{ record_json: string }>(
        "SELECT record_json FROM shot_feedback WHERE project_id = ? AND episode_id = ? ORDER BY created_at DESC, id DESC",
        projectId,
        episodeId,
      )
      .map((row) => ({ ...(JSON.parse(row.record_json) as ShotFeedback), projectId })),
  );
}

export function updateShotFeedbackStatus(
  projects: ProjectStore,
  projectId: string,
  feedbackId: string,
  status: ShotFeedbackStatus,
): ShotFeedback {
  if (status !== "open" && status !== "resolved") {
    throw new Error("意见状态无效，仅支持 open 或 resolved。");
  }
  return projects.withProjectDb(projectId, (db) => {
    const row = db.get<{ record_json: string }>(
      "SELECT record_json FROM shot_feedback WHERE project_id = ? AND id = ?",
      projectId,
      feedbackId,
    );
    if (!row) throw new Error("镜头意见不存在。");
    const next: ShotFeedback = { ...(JSON.parse(row.record_json) as ShotFeedback), projectId, status };
    db.run(
      "UPDATE shot_feedback SET record_json = ? WHERE project_id = ? AND id = ?",
      JSON.stringify(next),
      projectId,
      feedbackId,
    );
    return next;
  });
}
