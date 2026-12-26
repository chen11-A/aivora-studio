import { existsSync } from "node:fs";
import path from "node:path";
import { resolveActiveVisualTake, resolvePreviewVisualTake } from "../../shared/media-selection";
import {
  hasRequestedPostCameraMotion,
  isMotionSourceType,
  motionReviewBasis,
  type MotionSourceType,
  type SaveShotMotionReviewInput,
  type ShotMotionReview,
} from "../../shared/motion-review";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { sha256FileSyncChunked } from "./cas-file";
import type { ProjectStore } from "./project-store";
import { openSqlite } from "./sqlite-driver";

type ShotMotionReviewRow = {
  shot_id: string;
  project_id: string;
  take_id: string;
  media_sha256: string;
  basis: string;
  source_motion_type: string;
  primary_executor: string;
  overlay_approved: number;
  approval_note: string;
  reviewed_at: string;
};

function rowToMotionReview(row: ShotMotionReviewRow): ShotMotionReview {
  const sourceMotionType: MotionSourceType = isMotionSourceType(row.source_motion_type)
    ? row.source_motion_type
    : "source_video_motion";
  const primaryExecutor: MotionSourceType = isMotionSourceType(row.primary_executor)
    ? row.primary_executor
    : sourceMotionType;
  return {
    shotId: row.shot_id,
    projectId: row.project_id,
    takeId: row.take_id,
    mediaSha256: row.media_sha256,
    basis: row.basis ?? "",
    sourceMotionType,
    primaryExecutor,
    overlayApproved: Boolean(row.overlay_approved),
    approvalNote: row.approval_note ?? "",
    reviewedAt: row.reviewed_at,
  };
}

export function getShotMotionReview(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
): ShotMotionReview | null {
  return projects.withProjectDb(projectId, (db) => {
    const row = db.get<ShotMotionReviewRow>(
      `SELECT shot_id, project_id, take_id, media_sha256, basis, source_motion_type,
              primary_executor, overlay_approved, approval_note, reviewed_at
       FROM shot_motion_reviews
       WHERE project_id = ? AND shot_id = ?`,
      projectId,
      shotId,
    );
    return row ? rowToMotionReview(row) : null;
  });
}

export function listShotMotionReviews(
  projects: ProjectStore,
  projectId: string,
): ShotMotionReview[] {
  return projects.withProjectDb(projectId, (db) => {
    const rows = db.all<ShotMotionReviewRow>(
      `SELECT shot_id, project_id, take_id, media_sha256, basis, source_motion_type,
              primary_executor, overlay_approved, approval_note, reviewed_at
       FROM shot_motion_reviews
       WHERE project_id = ?
       ORDER BY reviewed_at DESC`,
      projectId,
    );
    return rows.map(rowToMotionReview);
  });
}

/**
 * Read-only lookup directly from a project's SQLite database for PlanDriftContext
 * (where only workspace.dirPath is supplied). Always closes its handle deterministically.
 */
export function readShotMotionReviewFromProjectDir(
  projectDir: string,
  shotId: string,
): ShotMotionReview | null {
  const dbPath = path.join(projectDir, "project.db");
  if (!existsSync(dbPath)) return null;
  let db: ReturnType<typeof openSqlite> | null = null;
  try {
    db = openSqlite(dbPath, { readOnly: true });
    const row = db.get<ShotMotionReviewRow>(
      `SELECT shot_id, project_id, take_id, media_sha256, basis, source_motion_type,
              primary_executor, overlay_approved, approval_note, reviewed_at
       FROM shot_motion_reviews
       WHERE shot_id = ?`,
      shotId,
    );
    return row ? rowToMotionReview(row) : null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

export function saveShotMotionReview(
  projects: ProjectStore,
  rawInput: SaveShotMotionReviewInput,
): ShotMotionReview {
  if (!rawInput || typeof rawInput !== "object") throw new Error("运动复核参数无效。");
  const projectId = String(rawInput.projectId ?? "").trim();
  const shotId = String(rawInput.shotId ?? "").trim();
  if (!projectId || !shotId) throw new Error("请指定有效的作品 ID 与镜头 ID。");
  if (!isMotionSourceType(rawInput.sourceMotionType)) throw new Error("未知的源运动类型。");
  if (!isMotionSourceType(rawInput.primaryExecutor)) throw new Error("未知的主执行者类型。");
  if (typeof rawInput.overlayApproved !== "boolean") throw new Error("请明确选择是否授权叠加。");
  const overlayApproved = rawInput.overlayApproved === true;
  const approvalNote = String(rawInput.approvalNote ?? "").trim().slice(0, 400);

  const ws = projects.openProject(projectId);
  const shot = ws.shots.find((s) => s.id === shotId);
  if (!shot) throw new Error("找不到指定镜头。");
  const take = resolveActiveVisualTake(shot, ws.takes) ?? resolvePreviewVisualTake(shot, ws.takes);
  if (!take || !take.mediaSha256) {
    throw new Error("请先为该镜头选定包含有效媒体摘要（SHA-256）的画面版本后再记录运动复核。");
  }

  const confinedFile = resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
  if (!confinedFile || !existsSync(confinedFile)) {
    throw new Error("找不到所选素材文件，无法校验媒体哈希并保存运动复核。");
  }
  const diskSha = sha256FileSyncChunked(confinedFile);
  if (diskSha !== take.mediaSha256) {
    throw new Error("所选素材文件内容已发生变化（哈希不匹配），请重新核实素材后再提交运动复核。");
  }

  const basis = motionReviewBasis(shot, take);
  if (overlayApproved && (take.kind !== "video" || take.id !== shot.selectedVideoTakeId ||
      !hasRequestedPostCameraMotion(shot) || !rawInput.expectedBasis)) {
    throw new Error("请先采用视频并核对当前运镜或震屏参数，再授权叠加。");
  }
  if (rawInput.expectedBasis && rawInput.expectedBasis !== basis) {
    throw new Error("镜头素材版本或运镜/裁切参数已变化，请刷新看片后再保存运动复核。");
  }

  const now = new Date().toISOString();
  return projects.withProjectDb(projectId, (db) =>
    db.transaction(() => {
      const fresh = projects.openProject(projectId);
      const currentShot = fresh.shots.find((s) => s.id === shotId);
      const currentTake =
        currentShot &&
        (resolveActiveVisualTake(currentShot, fresh.takes) ??
          resolvePreviewVisualTake(currentShot, fresh.takes));
      if (!currentShot || !currentTake || (overlayApproved && currentShot.selectedVideoTakeId !== take.id) ||
          motionReviewBasis(currentShot, currentTake) !== basis) {
        throw new Error("镜头素材或运动参数在提交期间已发生变化，请重新确认。");
      }

      db.run(
        `INSERT OR REPLACE INTO shot_motion_reviews (
          shot_id, project_id, take_id, media_sha256, basis,
          source_motion_type, primary_executor, overlay_approved, approval_note, reviewed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        shotId,
        projectId,
        take.id,
        take.mediaSha256,
        basis,
        rawInput.sourceMotionType,
        rawInput.primaryExecutor,
        overlayApproved ? 1 : 0,
        approvalNote,
        now,
      );
      const saved = db.get<ShotMotionReviewRow>(
        `SELECT shot_id, project_id, take_id, media_sha256, basis, source_motion_type,
                primary_executor, overlay_approved, approval_note, reviewed_at
         FROM shot_motion_reviews
         WHERE project_id = ? AND shot_id = ?`,
        projectId,
        shotId,
      );
      if (!saved) throw new Error("保存运动复核记录失败。");
      return rowToMotionReview(saved);
    }),
  );
}
