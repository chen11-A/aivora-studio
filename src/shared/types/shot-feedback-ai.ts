import type { ActionPolishProposal } from "./story-pipeline";
import type { RouteBinding } from "./provider";

export type ShotFeedbackAiTurn = {
  id: string; projectId: string; shotId: string; parentId: string | null; feedbackId: string | null;
  question: string; approvedContext: string; approvedConnection: string; approvedRoute: RouteBinding;
  proposal: ActionPolishProposal | null; answer?: string; rawResponse: string; ledgerId: string | null;
  costStatus: "unknown"; createdAt: string; acceptedAt: string | null;
};
export type ShotFeedbackAiAttempt = { id: string; projectId: string; shotId: string; status: string; turnId: string | null; createdAt: string; updatedAt: string; request: { feedback: string; approvedConnection: string; approvedRoute: RouteBinding } };

/** The exact previous turns included in a continuation; limited explicitly, never invented. */
export function feedbackConversationHistory(turns: ShotFeedbackAiTurn[], parentId: string | null): string {
  if (!parentId) return "";
  const byId = new Map(turns.map((turn) => [turn.id, turn]));
  const chain: ShotFeedbackAiTurn[] = [], seen = new Set<string>();
  let current: string | null = parentId;
  while (current) {
    if (seen.has(current) || chain.length >= 8) throw new Error("历史对话过长或存在循环，请开始新对话。");
    seen.add(current);
    const turn = byId.get(current);
    if (!turn) throw new Error("历史对话不存在或已变化，请重新选择。");
    chain.unshift(turn);
    current = turn.parentId;
  }
  return JSON.stringify(chain.map((turn) => ({ question: turn.question, response: turn.rawResponse })), null, 2);
}
