import { buildDirectorShotAssistantConnection } from "../../shared/director-assistant-context";
import type {
  DirectorShotAssistantReply,
  DirectorShotAssistantRequest,
  DirectorShotAssistantTurn,
} from "../../shared/director-v33-types";
import { CameraMoveSchema, ShotScaleSchema } from "../../shared/types/domain";
import { ActionPolishProposalSchema, type ActionPolishProposal } from "../../shared/types/story-pipeline";
import type { BudgetedTextCallResult } from "../jobs/paid-text-service";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import {
  acknowledgeFeedbackAttemptNoCharge,
  acceptShotFeedbackAiTurn,
  beginFeedbackAttempt,
  buildShotFeedbackContext,
  feedbackConversationHistory,
  finishFeedbackAttempt,
  listFeedbackAttempts,
  listShotFeedbackAiTurns,
  markFeedbackAttemptDispatched,
  saveShotFeedbackAiTurn,
} from "../storage/shot-feedback";
import { ACTION_POLISH_SKILL_VERSION, ACTION_POLISH_SYSTEM_PROMPT } from "./action-polish";

const SHOT_ASSISTANT_SYSTEM_PROMPT = `你是 AIVORA Studio 影视创作助手。先依据用户提供的工程文字证据直接回答问题；证据不足必须明确说未知，严禁假称看过视频或编造未提供的事实。
仅在有具体、合理的单镜修改建议时才填写 proposal 对象；纯问答或无法给出确定修改方案时 proposal 必须为 null。
只返回严格 JSON：
{"answer":"对用户问题的直接文字回答","proposal":null 或 {"refinedVisualPrompt":"...","suggestedScale":"近景","suggestedCameraMove":"固定","suggestedDurationSec":4,"actionBeats":["..."],"keyBeat":true,"keyBeatReason":"..."}}
提案字段规范：${ACTION_POLISH_SYSTEM_PROMPT.replace("只返回严格 JSON：", "字段说明：")}`;

export const buildDirectorShotConnectionSummary = buildDirectorShotAssistantConnection;

export function parseShotAssistantStrictProposal(
  rawObj: unknown,
  shot: { id: string; title: string; visualPrompt: string },
  providerSummary: string,
): ActionPolishProposal {
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    throw new Error("提案不是有效对象");
  }
  const parsed = rawObj as Record<string, unknown>;
  if (
    typeof parsed.refinedVisualPrompt !== "string" ||
    !parsed.refinedVisualPrompt.trim() ||
    !ShotScaleSchema.safeParse(parsed.suggestedScale).success ||
    !CameraMoveSchema.safeParse(parsed.suggestedCameraMove).success ||
    typeof parsed.suggestedDurationSec !== "number" ||
    !Number.isFinite(parsed.suggestedDurationSec) ||
    parsed.suggestedDurationSec < 1 ||
    parsed.suggestedDurationSec > 15 ||
    !Array.isArray(parsed.actionBeats) ||
    parsed.actionBeats.length === 0 ||
    parsed.actionBeats.some((item) => typeof item !== "string" || !item.trim()) ||
    typeof parsed.keyBeat !== "boolean" ||
    typeof parsed.keyBeatReason !== "string"
  ) {
    throw new Error("AI 回复缺少有效提案字段");
  }
  return ActionPolishProposalSchema.parse({
    skillTrace: {
      skillId: "action-polish",
      skillName: "镜头问答与可选提案",
      skillVersion: ACTION_POLISH_SKILL_VERSION,
      sourceMode: "ai",
      providerSummary,
      inputRangeLabel: shot.title,
      outputSummary: "AI 可选提案（与纯回答分离，需单独确认采纳）",
      warnings: [],
      executedAt: new Date().toISOString(),
    },
    shotId: shot.id,
    originalPrompt: shot.visualPrompt,
    refinedVisualPrompt: parsed.refinedVisualPrompt.trim(),
    suggestedScale: parsed.suggestedScale,
    suggestedCameraMove: parsed.suggestedCameraMove,
    suggestedDurationSec: Math.max(1, Math.min(15, Math.round(parsed.suggestedDurationSec))),
    actionBeats: parsed.actionBeats.map((x) => String(x).trim()).filter(Boolean),
    keyBeat: parsed.keyBeat,
    keyBeatReason: parsed.keyBeatReason,
  });
}

export function parseShotAssistantReplyJson(
  rawText: string,
  shot: { id: string; title: string; visualPrompt: string },
  providerSummary: string,
): {
  answer: string;
  proposal: ActionPolishProposal | null;
  proposalWarning: string | null;
} {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? trimmed;
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("AI 未返回有效 JSON 回答，请核对原始结果与费用后再决定是否重试。");
  }
  const parsed = JSON.parse(fenced.slice(start, end + 1)) as {
    answer?: unknown;
    proposal?: unknown;
  };
  if (typeof parsed.answer !== "string" || !parsed.answer.trim()) {
    throw new Error("AI 未返回有效文字回答，请核对原始结果与费用后再决定是否重试。");
  }
  let proposal: ActionPolishProposal | null = null;
  let proposalWarning: string | null = null;
  if (parsed.proposal !== null && parsed.proposal !== undefined) {
    try {
      proposal = parseShotAssistantStrictProposal(parsed.proposal, shot, providerSummary);
    } catch {
      proposalWarning = "模型返回的提案结构无效，已保留纯回答，未提供采纳操作。";
    }
  }
  return {
    answer: parsed.answer.trim(),
    proposal,
    proposalWarning,
  };
}

export async function runDirectorShotFeedbackAssist(
  input: DirectorShotAssistantRequest,
  deps: {
    projects: ProjectStore;
    globalConfig: GlobalConfigStore;
    runTextModel: (req: {
      projectId: string;
      shotId?: string | null;
      purpose: string;
      systemPrompt: string;
      userPrompt: string;
      maxOutputTokens?: number;
      beforeDispatch?: () => void;
    }) => Promise<BudgetedTextCallResult>;
  },
): Promise<DirectorShotAssistantReply> {
  const question = input.feedback?.trim() ?? "";
  if (!question || question.length > 4000) {
    return { ok: false, message: "请输入不超过 4000 字的镜头提问或反馈。" };
  }

  let attemptId: string | null = null;
  let turnId: string | null = null;

  const assertCurrent = () => {
    const currentWs = deps.projects.openProject(input.projectId);
    const snap = deps.globalConfig.getSnapshot();
    const expectedContext = buildShotFeedbackContext(currentWs, input.shotId);
    const expectedConnection = buildDirectorShotConnectionSummary(snap);
    if (
      expectedContext !== input.approvedContext ||
      expectedConnection !== input.approvedConnection ||
      JSON.stringify(snap.routing.script) !== JSON.stringify(input.approvedRoute)
    ) {
      throw new Error("镜头、相邻镜或模型连接已变化，请重新查看文字证据并确认后再发送。");
    }
    const existingTurns = listShotFeedbackAiTurns(deps.projects, input.projectId, input.shotId);
    const expectedHistory = feedbackConversationHistory(existingTurns, input.parentId ?? null);
    if (expectedHistory !== (input.approvedHistory ?? "")) {
      throw new Error("历史对话已变化，请重新查看并确认后再发送。");
    }
  };

  try {
    const ws = deps.projects.openProject(input.projectId);
    const shot = ws.shots.find((s) => s.id === input.shotId);
    if (!shot) return { ok: false, message: "镜头不存在" };
    const snap = deps.globalConfig.getSnapshot();
    if (!snap.routing.script) {
      return { ok: false, message: "请先在模型中心连接剧本模型；镜头问答需要真实 AI 推理。" };
    }
    assertCurrent();

    attemptId = beginFeedbackAttempt(deps.projects, input.projectId, input.shotId, {
      feedback: question,
      parentId: input.parentId ?? null,
      approvedHistory: input.approvedHistory ?? "",
      approvedContext: input.approvedContext,
      approvedConnection: input.approvedConnection,
      approvedRoute: input.approvedRoute,
    });

    const userPrompt = [
      "以下是作者已确认发送的作品、当前镜头与相邻镜的文字证据（不含视频或图片）：",
      input.approvedContext,
      `已确认的历史对话：${input.approvedHistory || "无"}`,
      `作者提问/反馈：${question}`,
      "证据不足请明确说明未知，严禁编造人物、动作或台词；仅在确有合适修改方案时给出 proposal，否则返回 proposal: null。",
    ].join("\n\n");

    const aiRes = await deps.runTextModel({
      projectId: input.projectId,
      shotId: input.shotId,
      purpose: `镜头问答：${shot.title}`,
      systemPrompt: SHOT_ASSISTANT_SYSTEM_PROMPT,
      userPrompt,
      maxOutputTokens: 2048,
      beforeDispatch: () => {
        assertCurrent();
        markFeedbackAttemptDispatched(deps.projects, input.projectId, attemptId!);
      },
    });

    if (!aiRes.ok) {
      return { ok: false, message: aiRes.message };
    }

    const parsed = parseShotAssistantReplyJson(aiRes.rawText, shot, aiRes.providerSummary);
    const saved = saveShotFeedbackAiTurn(deps.projects, {
      projectId: input.projectId,
      shotId: input.shotId,
      parentId: input.parentId ?? null,
      feedbackId: input.feedbackId ?? null,
      question,
      approvedContext: input.approvedContext,
      approvedConnection: input.approvedConnection,
      approvedRoute: input.approvedRoute,
      answer: parsed.answer,
      proposal: parsed.proposal,
      rawResponse: aiRes.rawText,
      ledgerId: aiRes.ledgerId ?? null,
      costStatus: "unknown",
    });
    turnId = saved.id;

    return {
      ok: true,
      answer: parsed.answer,
      ...(saved.proposal ? { proposal: saved.proposal } : {}),
      turnId: saved.id,
      ...(aiRes.ledgerId ? { ledgerId: aiRes.ledgerId } : {}),
      message:
        parsed.proposalWarning ??
        (saved.proposal
          ? "AI 已回答并附带可选提案（纯回答与提案已分离，需单独确认采纳）。"
          : "AI 已返回纯回答（无修改提案，镜头未改动）。"),
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : "镜头问答失败，请重试。",
    };
  } finally {
    if (attemptId) {
      finishFeedbackAttempt(deps.projects, input.projectId, attemptId, turnId);
    }
  }
}

export function listDirectorShotAssistantTurns(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
): DirectorShotAssistantTurn[] {
  return listShotFeedbackAiTurns(projects, projectId, shotId).map((turn) => ({
    ...turn,
    answer: turn.answer ?? turn.rawResponse,
  }));
}

export function acceptDirectorShotAssistantProposal(
  projects: ProjectStore,
  input: { projectId: string; shotId: string; turnId: string },
) {
  try {
    const workspace = acceptShotFeedbackAiTurn(projects, input);
    return {
      ok: true,
      workspace,
      message: "已采纳该条可选提案并更新当前镜头。",
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : "采纳提案失败",
    };
  }
}

export function listDirectorShotAssistantAttempts(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
) {
  return listFeedbackAttempts(projects, projectId, shotId);
}

export function acknowledgeDirectorShotAssistantNoCharge(
  projects: ProjectStore,
  input: { projectId: string; shotId: string; attemptId: string },
): { ok: boolean; message: string } {
  try {
    acknowledgeFeedbackAttemptNoCharge(projects, input);
    return { ok: true, message: "已登记核对未扣费状态，现在可重新发起提问。" };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : "登记状态失败",
    };
  }
}
