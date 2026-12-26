import { CameraMoveSchema, ShotScaleSchema, type Asset, type Shot } from "../../shared/types/domain";
import {
  ActionPolishProposalSchema,
  type ActionPolishProposal,
} from "../../shared/types/story-pipeline";
import { detectKeyBeat } from "./cast-extractor";
import { shotFeedbackConnection, shotFeedbackContext } from "../../shared/shot-feedback-context";

export const ACTION_POLISH_SKILL_VERSION = "1.1.0";

export const ACTION_POLISH_SYSTEM_PROMPT = `你是 AIVORA Studio 的单镜动作精修助手：仅针对一个复杂动作/情绪镜头，将其拆解为清晰的起势—发力—定格三拍视觉描述，不编造原文以外的人物或台词。保留既定的触发者、受影响对象、动作顺序和收镜结果，不把被迫改成主动；原文未说明的动作不补写。不必移动角色或镜头来突出结果，可以通过同机位内的构图与局部光线提高可辨性。只返回严格 JSON：
{
  "refinedVisualPrompt": "起势、过程与定格清晰的镜头画面描述",
  "suggestedScale": "近景",
  "suggestedCameraMove": "跟拍",
  "suggestedDurationSec": 4,
  "actionBeats": ["起势拍", "发力/交互拍", "落点/反应定格"],
  "keyBeat": true,
  "keyBeatReason": "简述本镜为何是关键动作/道具节拍"
}`;

export function buildActionPolishUserPrompt(shot: Shot, assets: Asset[]): string {
  const boundNames = shot.characterAssetIds
    .map((id) => assets.find((a) => a.id === id)?.name)
    .filter(Boolean)
    .join("、");
  return [
    `镜头标题：${shot.title}`,
    `当前景别/运镜/时长：${shot.scale} · ${shot.cameraMove} · ${shot.durationSec}s`,
    boundNames ? `已绑定角色/场景：${boundNames}` : "",
    shot.dialogue ? `本镜台词（${shot.speaker || "待确认"}）：${shot.dialogue}` : "本镜无台词",
    `原画面描述：${shot.visualPrompt || shot.title}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildOfflineActionPolish(
  shot: Pick<Shot, "id" | "title" | "visualPrompt" | "characterAssetIds" | "keyBeatReason" | "scale" | "cameraMove" | "durationSec">,
  assets: Asset[],
): ActionPolishProposal {
  const base = shot.visualPrompt.trim() || shot.title;
  const beat = detectKeyBeat(base);
  const sentences = base
    .split(/(?<=[。！？；;])\s*/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  const actionBeats = [
    sentences.length > 1
      ? `起势：${sentences[0]}`
      : "起势：按原描述建立位置、朝向和起始状态。",
    `过程：${sentences.length > 2 ? sentences.slice(1, -1).join("") : (sentences[1] ?? base)}`,
    sentences.length > 2
      ? `结果：${sentences.at(-1)}`
      : "结果：保留原描述明确给出的收镜状态，不添加动作。",
  ];

  const charNames = shot.characterAssetIds
    .map((id) => assets.find((a) => a.id === id)?.name)
    .filter(Boolean);
  const refinedVisualPrompt = [
    `${shot.scale}起幅，${base}`,
    charNames.length > 0 ? `焦点锁定${charNames.join("与")}的动作衔接与视线方向` : "",
    "在现有景别和时长内呈现原有动作与结果，不添加动作，不强制定格。",
  ]
    .filter(Boolean)
    .join("；");

  return {
    skillTrace: {
      skillId: "action-polish",
      skillName: "单镜动作精修",
      skillVersion: ACTION_POLISH_SKILL_VERSION,
      sourceMode: "offline_preview",
      providerSummary: "本地动作三拍精修建议（仅建议，确认后采纳）",
      inputRangeLabel: shot.title,
      outputSummary: `拆解 ${actionBeats.length} 个动作节拍`,
      warnings: [],
      executedAt: new Date().toISOString(),
    },
    shotId: shot.id,
    originalPrompt: base,
    refinedVisualPrompt,
    suggestedScale: shot.scale,
    suggestedCameraMove: shot.cameraMove,
    suggestedDurationSec: Math.max(1, Math.min(15, Math.round(shot.durationSec))),
    actionBeats,
    keyBeat: true,
    keyBeatReason: beat.reason || shot.keyBeatReason || "用户主动精修的核心动作镜",
  };
}

export function parseActionPolishJson(
  rawText: string,
  shot: Shot,
  providerSummary: string,
  strictFeedback = false,
): ActionPolishProposal {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? trimmed;
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("动作精修返回内容未包含合法 JSON");
  }
  const parsed = JSON.parse(fenced.slice(start, end + 1)) as Record<string, unknown>;
  if (strictFeedback && (typeof parsed.refinedVisualPrompt !== "string" || !parsed.refinedVisualPrompt.trim() || !ShotScaleSchema.safeParse(parsed.suggestedScale).success || !CameraMoveSchema.safeParse(parsed.suggestedCameraMove).success || typeof parsed.suggestedDurationSec !== "number" || !Number.isFinite(parsed.suggestedDurationSec) || parsed.suggestedDurationSec < 1 || parsed.suggestedDurationSec > 15 || !Array.isArray(parsed.actionBeats) || parsed.actionBeats.length === 0 || parsed.actionBeats.some((item) => typeof item !== "string" || !item.trim()) || typeof parsed.keyBeat !== "boolean" || typeof parsed.keyBeatReason !== "string")) throw new Error("AI 回复缺少有效提案字段，请检查原始结果与费用后再决定是否重试。");
  const rawDur = Number.parseFloat(String(parsed.suggestedDurationSec ?? shot.durationSec));
  const safeDur = Number.isFinite(rawDur)
    ? Math.max(1, Math.min(15, Math.round(rawDur)))
    : Math.max(1, Math.min(15, Math.round(shot.durationSec)));
  return ActionPolishProposalSchema.parse({
    skillTrace: {
      skillId: "action-polish",
      skillName: "单镜动作精修",
      skillVersion: ACTION_POLISH_SKILL_VERSION,
      sourceMode: "ai",
      providerSummary,
      inputRangeLabel: shot.title,
      outputSummary: "已生成 AI 动作精修提案（确认后采纳）",
      warnings: [],
      executedAt: new Date().toISOString(),
    },
    shotId: shot.id,
    originalPrompt: shot.visualPrompt,
    refinedVisualPrompt:
      typeof parsed.refinedVisualPrompt === "string" && parsed.refinedVisualPrompt.trim()
        ? parsed.refinedVisualPrompt.trim()
        : shot.visualPrompt || shot.title,
    suggestedScale: parsed.suggestedScale ?? shot.scale,
    suggestedCameraMove: parsed.suggestedCameraMove ?? shot.cameraMove,
    suggestedDurationSec: safeDur,
    actionBeats: Array.isArray(parsed.actionBeats)
      ? parsed.actionBeats.map((x) => String(x)).filter(Boolean)
      : [],
    keyBeat: parsed.keyBeat !== undefined ? Boolean(parsed.keyBeat) : true,
    keyBeatReason: String(parsed.keyBeatReason ?? shot.keyBeatReason ?? ""),
  });
}

export async function runActionPolishProposal(params: {
  workspace: import("../../shared/types/domain").ProjectWorkspace;
  shotId: string;
  modelCenter: import("../../shared/types/provider").ModelCenterSnapshot;
  feedbackRequest?: { feedback: string; feedbackId?: string | null; parentId?: string | null; approvedHistory?: string; approvedContext: string; approvedConnection: string; approvedRoute: import("../../shared/types/provider").RouteBinding };
  selectedFeedback?: import("../../shared/types/shot-feedback").ShotFeedback | null;
  assertFeedbackCurrent?: () => void;
  runTextModel: (req: {
    projectId: string;
    shotId?: string | null;
    purpose: string;
    systemPrompt: string;
    userPrompt: string;
    maxOutputTokens?: number;
    beforeDispatch?: () => void;
  }) => Promise<import("../jobs/paid-text-service").BudgetedTextCallResult>;
}): Promise<{ ok: boolean; proposal?: ActionPolishProposal; answer?: string; rawResponse?: string; ledgerId?: string; message: string }> {
  const { workspace, shotId, modelCenter, runTextModel, feedbackRequest, selectedFeedback, assertFeedbackCurrent } = params;
  const shot = workspace.shots.find((s) => s.id === shotId);
  if (!shot) return { ok: false, message: "镜头不存在" };

  if (feedbackRequest) {
    if (typeof feedbackRequest.feedback !== "string" || !feedbackRequest.feedback.trim() || feedbackRequest.feedback.length > 4000 || typeof feedbackRequest.approvedContext !== "string" || !feedbackRequest.approvedRoute) return { ok: false, message: "请填写有效的镜头反馈并重新确认。" };
    if (shotFeedbackContext(workspace, shotId, selectedFeedback) !== feedbackRequest.approvedContext || shotFeedbackConnection(modelCenter) !== feedbackRequest.approvedConnection || JSON.stringify(modelCenter.routing.script) !== JSON.stringify(feedbackRequest.approvedRoute)) return { ok: false, message: "镜头、相邻镜或模型连接已变化，请重新查看并确认。" };
  }

  if (
    !modelCenter.vaultAvailable &&
    (!modelCenter.routing.script || modelCenter.routing.script.source === "oauth")
  ) {
    return { ok: false, message: "未登录／本机无法安全保存凭证：无法调用 AI 动作精修。" };
  }
  if (!modelCenter.routing.script) {
    if (feedbackRequest) return { ok: false, message: "请先连接剧本模型；此反馈需要真实 AI 推理。" };
    return {
      ok: true,
      proposal: buildOfflineActionPolish(shot, workspace.assets),
      message: "已生成动作三拍精修建议（确认后采纳）",
    };
  }

  try {
    const userPrompt = feedbackRequest
      ? `以下是用户已确认发送的作品和镜头文本证据：\n${feedbackRequest.approvedContext}\n已确认的历史对话：${feedbackRequest.approvedHistory || "无"}\n用户反馈：${feedbackRequest.feedback.trim()}\n证据不足请明确说明，不要编造人物、动作或台词。`
      : buildActionPolishUserPrompt(shot, workspace.assets);
    const aiRes = await runTextModel({
      projectId: workspace.project.id,
      shotId: shot.id,
      purpose: `动作精修：${shot.title}`,
      systemPrompt: feedbackRequest ? `你是影视创作助手。先依据提供的文字证据直接回答用户的问题；证据不足必须明确说未知，不能假称看见视频或编造事实。仅在有合适修改建议时给可选提案；单纯提问可以没有提案。只输出 JSON：{"answer":"对用户问题的回答","proposal":null 或动作精修提案对象,"localTools":[]}。可选 localTools 仅可建议：{"kind":"read_current_shot"}、{"kind":"show_keyframe","edge":"first"或"last"}、{"kind":"preview_timeline"}、{"kind":"preview_cut","trimInSec":数字,"trimOutSec":数字}。这些是作者可选的本地工具建议，不会自动执行；你没有看到关键帧，不能把建议当工具结果或编造画面。提案对象字段要求如下：${ACTION_POLISH_SYSTEM_PROMPT.replace("只返回严格 JSON：", "提案对象字段：")}` : ACTION_POLISH_SYSTEM_PROMPT,
      userPrompt,
      maxOutputTokens: 2048,
      ...(feedbackRequest ? { beforeDispatch: assertFeedbackCurrent } : {}),
    });
    if (!aiRes.ok) {
      if (feedbackRequest) return { ok: false, message: aiRes.message };
      if (aiRes.budgetBlocked || aiRes.authBlocked) {
        return { ok: false, message: aiRes.message };
      }
      return {
        ok: true,
        proposal: buildOfflineActionPolish(shot, workspace.assets),
        message: `${aiRes.message}，已切换本地动作精修建议`,
      };
    }
    if (feedbackRequest) {
      const raw = aiRes.rawText.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
      const parsed = JSON.parse(raw) as { answer?: unknown; proposal?: unknown };
      if (typeof parsed.answer !== "string" || !parsed.answer.trim()) throw new Error("AI 未返回有效回答，请核对原始结果及费用后再决定是否重试。");
      let proposal: ActionPolishProposal | undefined;
      let proposalWarning = "";
      if (parsed.proposal != null) {
        try { proposal = parseActionPolishJson(JSON.stringify(parsed.proposal), shot, aiRes.providerSummary, true); }
        catch { proposalWarning = "模型返回的提案无效，已保留回答，未提供采纳操作。"; }
      }
      if (proposal) { proposal.feedbackContext = feedbackRequest.approvedContext; proposal.feedbackRawResponse = aiRes.rawText; if (aiRes.ledgerId) proposal.feedbackLedgerId = aiRes.ledgerId; }
      return { ok: true, answer: parsed.answer.trim(), ...(proposal ? { proposal } : {}), rawResponse: aiRes.rawText, ...(aiRes.ledgerId ? { ledgerId: aiRes.ledgerId } : {}), message: proposalWarning || "AI 已回答；如有提案需单独确认。" };
    }
    const proposal = parseActionPolishJson(aiRes.rawText, shot, aiRes.providerSummary);
    return {
      ok: true,
      proposal,
      message: "已生成 AI 动作精修提案（确认后采纳）",
    };
  } catch (error) {
    if (feedbackRequest) return { ok: false, message: error instanceof Error ? error.message : "AI 镜头反馈失败，请重试。" };
    return {
      ok: true,
      proposal: buildOfflineActionPolish(shot, workspace.assets),
      message: "AI 精修解析失败，已回退本地三拍动作建议",
    };
  }
}
