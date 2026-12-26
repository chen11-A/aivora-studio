import { shotFeedbackConnection, shotFeedbackContext } from "../../shared/shot-feedback-context";
import type { RouteBinding } from "../../shared/types/provider";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { feedbackConversationHistory } from "../../shared/types/shot-feedback-ai";
import { listShotFeedbackAiTurns, saveShotFeedbackAiTurn } from "../storage/shot-feedback-ai";
import { listShotFeedback } from "../storage/shot-feedback";
import type { ActionPolishProposal } from "../../shared/types/story-pipeline";
import { resolveActiveVisualTake } from "../../shared/media-selection";
import { hashConfinedFile } from "../jobs/locked-media-integrity";

export function assertShotFeedbackCurrent(projects: ProjectStore, config: GlobalConfigStore, input: { projectId: string; shotId: string; feedbackRequest?: { feedback: string; feedbackId?: string | null; parentId?: string | null; approvedHistory?: string; approvedContext: string; approvedConnection: string; approvedRoute: RouteBinding } }): void {
  const current = projects.openProject(input.projectId);
  const snapshot = config.getSnapshot();
  const request = input.feedbackRequest;
  const savedFeedback = request?.feedbackId
    ? listShotFeedback(projects, input.projectId, input.shotId).find((item) => item.id === request.feedbackId) ?? null
    : null;
  if (!request || shotFeedbackContext(current, input.shotId, savedFeedback) !== request.approvedContext || shotFeedbackConnection(snapshot) !== request.approvedConnection || JSON.stringify(snapshot.routing.script) !== JSON.stringify(request.approvedRoute)) throw new Error("镜头、相邻镜或模型连接已变化，请重新查看并确认。");
  const target = current.shots.find((shot) => shot.id === input.shotId)!;
  const ordered = current.shots.filter((shot) => shot.episodeId === target.episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  const index = ordered.findIndex((shot) => shot.id === target.id);
  for (const shot of ordered.slice(Math.max(0, index - 1), index + 2)) {
    const take = resolveActiveVisualTake(shot, current.takes);
    if (take?.mediaSha256 && hashConfinedFile(current.dirPath, take.mediaPath) !== take.mediaSha256) throw new Error("镜头或相邻镜已选素材与记录摘要不一致，请重新核对后确认。");
  }
  if (request.feedbackId && (!savedFeedback || savedFeedback.text !== request.feedback.trim())) throw new Error("关联意见已变化，请重新选择。");
  if (feedbackConversationHistory(listShotFeedbackAiTurns(projects, input.projectId, input.shotId), request.parentId ?? null) !== (request.approvedHistory ?? "")) throw new Error("对话历史已变化，请重新查看并确认。");
}

export function persistShotFeedbackResult(projects: ProjectStore, input: { projectId: string; shotId: string; feedbackRequest?: { feedback: string; feedbackId?: string | null; parentId?: string | null; approvedContext: string; approvedConnection: string; approvedRoute: RouteBinding } }, result: { ok: boolean; proposal?: ActionPolishProposal; answer?: string; rawResponse?: string; ledgerId?: string; message: string }) {
  if (!input.feedbackRequest || !result.ok || !result.answer || !result.rawResponse) return result;
  try {
    const request = input.feedbackRequest;
    const turn = saveShotFeedbackAiTurn(projects, { projectId: input.projectId, shotId: input.shotId, parentId: request.parentId ?? null, feedbackId: request.feedbackId ?? null, question: request.feedback.trim(), approvedContext: request.approvedContext, approvedConnection: request.approvedConnection, approvedRoute: request.approvedRoute, proposal: result.proposal ?? null, answer: result.answer, rawResponse: result.rawResponse, ledgerId: result.ledgerId ?? null, costStatus: "unknown" });
    return { ...result, ...(turn.proposal ? { proposal: turn.proposal } : {}), turnId: turn.id };
  } catch (error) { return { ok: false, message: `AI 已返回但对话保存失败，请先核对费用后再决定是否重试：${error instanceof Error ? error.message : String(error)}` }; }
}
