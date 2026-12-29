import { createHash, randomUUID } from "node:crypto";
import type { ProjectStore } from "./project-store";
import type { ShotFeedbackAiAttempt } from "./shot-feedback";

const activeAttempts = new Set<string>();

export function beginFeedbackAttempt(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
  request: unknown,
): string {
  const inputHash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  const id = `feedback_attempt_${randomUUID()}`;
  const now = new Date().toISOString();
  projects.withProjectDb(projectId, (db) =>
    db.transaction(() => {
      const rows = db.all<{ id: string; status: string }>(
        `SELECT id, status FROM shot_feedback_ai_attempts
         WHERE project_id = ? AND shot_id = ? AND input_hash = ? AND status IN ('prepared', 'dispatched', 'unknown')`,
        projectId,
        shotId,
        inputHash,
      );
      for (const row of rows) {
        if (row.status === "prepared" && !activeAttempts.has(row.id)) {
          db.run(
            "UPDATE shot_feedback_ai_attempts SET status = 'not_sent', updated_at = ? WHERE id = ?",
            now,
            row.id,
          );
        } else {
          throw new Error("同一反馈请求正在处理或费用未知；请先核对后再处理，系统不会自动重发。");
        }
      }
      db.run(
        `INSERT INTO shot_feedback_ai_attempts (id, project_id, shot_id, input_hash, request_json, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'prepared', ?, ?)`,
        id,
        projectId,
        shotId,
        inputHash,
        JSON.stringify(request),
        now,
        now,
      );
    }),
  );
  activeAttempts.add(id);
  return id;
}

export function markFeedbackAttemptDispatched(
  projects: ProjectStore,
  projectId: string,
  id: string,
): void {
  projects.withProjectDb(projectId, (db) =>
    db.run(
      "UPDATE shot_feedback_ai_attempts SET status = 'dispatched', updated_at = ? WHERE id = ? AND status = 'prepared'",
      new Date().toISOString(),
      id,
    ),
  );
}

export function finishFeedbackAttempt(
  projects: ProjectStore,
  projectId: string,
  id: string,
  turnId: string | null,
): void {
  try {
    projects.withProjectDb(projectId, (db) =>
      db.run(
        `UPDATE shot_feedback_ai_attempts
         SET status = CASE WHEN ? IS NOT NULL THEN 'succeeded' WHEN status = 'prepared' THEN 'not_sent' ELSE 'unknown' END,
             turn_id = ?, updated_at = ?
         WHERE id = ?`,
        turnId,
        turnId,
        new Date().toISOString(),
        id,
      ),
    );
  } finally {
    activeAttempts.delete(id);
  }
}

export function listFeedbackAttempts(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
): ShotFeedbackAiAttempt[] {
  return projects.withProjectDb(projectId, (db) =>
    db
      .all<{
        id: string;
        status: string;
        request_json: string;
        turn_id: string | null;
        created_at: string;
        updated_at: string;
      }>(
        "SELECT id, status, request_json, turn_id, created_at, updated_at FROM shot_feedback_ai_attempts WHERE project_id = ? AND shot_id = ? ORDER BY created_at, id",
        projectId,
        shotId,
      )
      .map((row) => ({
        id: row.id,
        projectId,
        shotId,
        status: row.status,
        request: JSON.parse(row.request_json) as ShotFeedbackAiAttempt["request"],
        turnId: row.turn_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
  );
}

export function acknowledgeFeedbackAttemptNoCharge(
  projects: ProjectStore,
  input: { projectId: string; shotId: string; attemptId: string },
): void {
  if (activeAttempts.has(input.attemptId)) {
    throw new Error("请求仍在处理，请等待结果。");
  }
  projects.withProjectDb(input.projectId, (db) =>
    db.transaction(() => {
      const row = db.get<{ status: string }>(
        "SELECT status FROM shot_feedback_ai_attempts WHERE id = ? AND project_id = ? AND shot_id = ?",
        input.attemptId,
        input.projectId,
        input.shotId,
      );
      if (!row || !["unknown", "dispatched"].includes(row.status)) {
        throw new Error("该请求不需要此项处理。");
      }
      db.run(
        "UPDATE shot_feedback_ai_attempts SET status = 'user_declared_no_charge', updated_at = ? WHERE id = ?",
        new Date().toISOString(),
        input.attemptId,
      );
    }),
  );
}
