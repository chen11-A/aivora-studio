import { randomUUID } from "node:crypto";
import { shotFeedbackContext } from "../../shared/shot-feedback-context";
import { feedbackConversationHistory, type ShotFeedbackAiTurn } from "../../shared/types/shot-feedback-ai";
import type { ShotFeedback } from "../../shared/types/shot-feedback";
import type { ProjectStore } from "./project-store";
import { updateShotInDb } from "./shot-mutations";

export function listShotFeedbackAiTurns(projects: ProjectStore, projectId: string, shotId: string): ShotFeedbackAiTurn[] {
  return projects.withProjectDb(projectId, (db) => db.all<{ record_json: string; accepted_at: string | null }>("SELECT record_json, accepted_at FROM shot_feedback_ai_turns WHERE project_id = ? AND shot_id = ? ORDER BY created_at, id", projectId, shotId).map((row) => ({ ...JSON.parse(row.record_json) as ShotFeedbackAiTurn, acceptedAt: row.accepted_at })));
}

export function saveShotFeedbackAiTurn(projects: ProjectStore, input: Omit<ShotFeedbackAiTurn, "id" | "createdAt" | "acceptedAt">): ShotFeedbackAiTurn {
  const turn: ShotFeedbackAiTurn = { ...input, id: `feedback_ai_${randomUUID()}`, createdAt: new Date().toISOString(), acceptedAt: null };
  if (turn.proposal) turn.proposal.feedbackTurnId = turn.id;
  projects.withProjectDb(input.projectId, (db) => db.transaction(() => {
    if (input.feedbackId) {
      const found = db.get<{ record_json: string }>("SELECT record_json FROM shot_feedback WHERE id = ? AND project_id = ? AND shot_id = ?", input.feedbackId, input.projectId, input.shotId);
      if (!found || (JSON.parse(found.record_json) as { text?: string }).text !== input.question) throw new Error("所选意见已变化，请重新选择。");
    }
    if (input.parentId) feedbackConversationHistory(listShotFeedbackAiTurns(projects, input.projectId, input.shotId), input.parentId);
    db.run("INSERT INTO shot_feedback_ai_turns (id, project_id, shot_id, parent_id, feedback_id, record_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", turn.id, turn.projectId, turn.shotId, turn.parentId, turn.feedbackId, JSON.stringify(turn), turn.createdAt);
  }));
  return turn;
}

export function acceptShotFeedbackAiTurn(projects: ProjectStore, input: { projectId: string; shotId: string; turnId: string }) {
  projects.withProjectDb(input.projectId, (db) => db.transaction(() => {
    const row = db.get<{ record_json: string; accepted_at: string | null }>("SELECT record_json, accepted_at FROM shot_feedback_ai_turns WHERE id = ? AND project_id = ? AND shot_id = ?", input.turnId, input.projectId, input.shotId);
    if (!row || row.accepted_at) throw new Error("提案不存在或已采纳。");
    const turn = JSON.parse(row.record_json) as ShotFeedbackAiTurn;
    const fbRow = turn.feedbackId
      ? db.get<{ record_json: string }>("SELECT record_json FROM shot_feedback WHERE id = ? AND project_id = ? AND shot_id = ?", turn.feedbackId, input.projectId, input.shotId)
      : null;
    const linkedFeedback = fbRow ? (JSON.parse(fbRow.record_json) as ShotFeedback) : null;
    if (shotFeedbackContext(projects.openProject(input.projectId), input.shotId, linkedFeedback) !== turn.approvedContext) throw new Error("镜头、选版或相邻镜已变化，请重新生成提案。");
    const proposal = turn.proposal;
    if (!proposal) throw new Error("此回答没有可采纳的提案。");
    updateShotInDb(db, { projectId: input.projectId, shotId: input.shotId, visualPrompt: proposal.refinedVisualPrompt, scale: proposal.suggestedScale, cameraMove: proposal.suggestedCameraMove, durationSec: proposal.suggestedDurationSec, keyBeat: proposal.keyBeat, keyBeatReason: proposal.keyBeatReason });
    db.run("UPDATE shot_feedback_ai_turns SET accepted_at = ? WHERE id = ?", new Date().toISOString(), input.turnId);
  }));
  return projects.openProject(input.projectId);
}
