import type { ModelCenterSnapshot, RouteBinding } from "../../shared/types/provider";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { beginFeedbackAttempt, finishFeedbackAttempt, markFeedbackAttemptDispatched } from "../storage/shot-feedback-ai-attempts";
import { listShotFeedback } from "../storage/shot-feedback";
import { runActionPolishProposal } from "./action-polish";
import { assertShotFeedbackCurrent, persistShotFeedbackResult } from "./shot-feedback-current";

type Request = { feedback: string; feedbackId?: string | null; parentId?: string | null; approvedHistory?: string; approvedContext: string; approvedConnection: string; approvedRoute: RouteBinding };
export async function runTrackedShotFeedback(input: { projectId: string; shotId: string; feedbackRequest: Request }, deps: { projects: ProjectStore; globalConfig: GlobalConfigStore; workspace: ProjectWorkspace; modelCenter: ModelCenterSnapshot; runTextModel: Parameters<typeof runActionPolishProposal>[0]["runTextModel"] }) {
  let attemptId: string | null = null;
  let turnId: string | null = null;
  try {
    assertShotFeedbackCurrent(deps.projects, deps.globalConfig, input);
    const req = input.feedbackRequest;
    const selectedFeedback = req.feedbackId
      ? listShotFeedback(deps.projects, input.projectId, input.shotId).find((item) => item.id === req.feedbackId) ?? null
      : null;
    attemptId = beginFeedbackAttempt(deps.projects, input.projectId, input.shotId, { feedback: req.feedback.trim(), parentId: req.parentId ?? null, approvedHistory: req.approvedHistory ?? "", approvedContext: req.approvedContext, approvedConnection: req.approvedConnection, approvedRoute: req.approvedRoute });
    const result = await runActionPolishProposal({ workspace: deps.workspace, shotId: input.shotId, modelCenter: deps.modelCenter, feedbackRequest: req, selectedFeedback, runTextModel: deps.runTextModel, assertFeedbackCurrent: () => { assertShotFeedbackCurrent(deps.projects, deps.globalConfig, input); markFeedbackAttemptDispatched(deps.projects, input.projectId, attemptId!); } });
    const stored = persistShotFeedbackResult(deps.projects, input, result);
    turnId = "turnId" in stored ? stored.turnId ?? null : null;
    return stored;
  } catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) }; }
  finally { if (attemptId) finishFeedbackAttempt(deps.projects, input.projectId, attemptId, turnId); }
}
