import { planAstraCut } from "./astra-cut";
import { directorTools } from "./astra-director-plan";
import { isVideoMediaPath, resolvePreviewVisualTake, resolveShotTrimWindow } from "../../shared/media-selection";
import {
  AstraMediaAccessModeSchema,
  describeAstraAccessMode,
  parseAstraLocalTools,
  type AstraLocalTool,
  type AstraMediaAccessMode,
  type AstraOutboundPayloadAudit,
  type AstraRunLocalToolInput,
  type AstraSuggestToolsInput,
  type AstraToolSuggestionTurn,
} from "../../shared/types/astra-local-tools";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import type { ProjectStore } from "../storage/project-store";
import { buildShotFeedbackContext, listShotFeedbackAiTurns, saveShotFeedbackAiTurn, type ShotFeedbackAiTurn } from "../storage/shot-feedback";

export type AstraModelRequestPayload = {
  accessMode: AstraMediaAccessMode;
  instruction: string;
  shotDescriptionJson: string;
  images: Array<{ label: string; mediaPath: string; sha256: string }>;
  videos: Array<{ label: string; mediaPath: string; sha256: string }>;
};

export type AstraLocalTextModel = (
  payload: AstraModelRequestPayload,
) => string | Promise<string>;

/**
 * Deterministic 100% offline structured suggestion planner (zero network calls).
 * Parses author intent into explicit structured tool suggestions that still require
 * individual per-tool user consent before execution.
 */
function buildOfflineLocalToolSuggestions(
  _ws: ProjectWorkspace,
  shot: Shot,
  instruction: string,
): { answer: string; localTools: AstraLocalTool[] } {
  const text = instruction.trim();
  const tools: AstraLocalTool[] = [];
  const cut = planAstraCut(text, shot);
  if (cut) tools.push(cut.tool);

  // Speed adjustment intent
  const speedMatch = text.match(/(?:调速|倍速|加速|减速|速度)[^\d]{0,6}(\d+(?:\.\d+)?)/);
  if (speedMatch) {
    const rate = Number(speedMatch[1]);
    if (rate < 0.5 || rate > 2) throw new Error("建议速度须在 0.5 到 2 倍之间。");
    tools.push({ kind: "adjust_speed", playbackRate: Number(rate.toFixed(2)) });
  } else if (/慢放|放慢|减速/.test(text)) {
    tools.push({ kind: "adjust_speed", playbackRate: 0.75 });
  } else if (/加快|加速|快放/.test(text)) {
    tools.push({ kind: "adjust_speed", playbackRate: 1.25 });
  }

  // Subtitle intent
  const quotedSubtitle = text.match(/(?:字幕|加上|改为|台词)[^「“"':：\n]{0,4}[「“"':：]\s*([^」”"'\n]{1,120})/);
  if (quotedSubtitle && quotedSubtitle[1]?.trim()) {
    tools.push({ kind: "add_subtitle", subtitle: quotedSubtitle[1].trim() });
  } else if (/字幕/.test(text)) {
    const fallback = shot.dialogue.trim() || `${shot.title} 字幕`;
    tools.push({ kind: "add_subtitle", subtitle: fallback.slice(0, 120) });
  }

  // Keyframe inspection
  if (/尾帧|末帧|结尾帧/.test(text)) {
    tools.push({ kind: "show_keyframe", edge: "last" });
  } else if (/首帧|关键帧|静帧/.test(text)) {
    tools.push({ kind: "show_keyframe", edge: "first" });
  }

  // Timeline / preview
  if (/时间轴|整集/.test(text)) {
    tools.push({ kind: "preview_timeline" });
  }
  if (/预览|试排|渲染|接缝/.test(text) || tools.length === 0) {
    tools.push({ kind: "render_preview", scope: /接缝/.test(text) ? "seam" : "shot" });
  }
  if (!tools.some((t) => t.kind === "read_current_shot")) {
    tools.push({ kind: "read_current_shot" });
  }

  return {
    answer: (cut?.note ?? "") + `已根据本镜文字描述（未读取/上传任何画面）整理出 ${tools.length} 项本地受控工具建议；每项均需您单独同意后在本地 FFmpeg 执行预览，确认差异后再决定是否采纳。`,
    localTools: tools.slice(0, 8),
  };
}

function parseStoredTurn(turn: ShotFeedbackAiTurn): AstraToolSuggestionTurn {
  let answer = turn.answer ?? "";
  let outboundAudit: AstraOutboundPayloadAudit = {
    accessMode: "description_only",
    visualConsentGranted: false,
    sentTextBytes: 0,
    sentImageCount: 0,
    sentVideoCount: 0,
    sentMediaSha256s: [],
    outboundNetworkUsed: false,
    modelLabel: turn.approvedConnection || "local-offline",
    note: "仅读取文字描述（未向模型外发任何图片或视频）。",
  };
  try {
    const parsed = JSON.parse(
      turn.rawResponse
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, ""),
    ) as { answer?: unknown; outboundAudit?: AstraOutboundPayloadAudit };
    if (typeof parsed.answer === "string") answer = parsed.answer;
    if (parsed.outboundAudit && typeof parsed.outboundAudit === "object") {
      outboundAudit = parsed.outboundAudit;
      if (outboundAudit.outboundNetworkUsed === false && !outboundAudit.preparedMediaSha256s) {
        outboundAudit = { ...outboundAudit, preparedMediaSha256s: outboundAudit.sentMediaSha256s,
          sentTextBytes: 0, sentImageCount: 0, sentVideoCount: 0, sentMediaSha256s: [], note: "本地规划，未外发" };
      }
    }
  } catch {
    // Keep defaults
  }
  return {
    id: turn.id,
    projectId: turn.projectId,
    shotId: turn.shotId,
    instruction: turn.question,
    answer,
    tools: parseAstraLocalTools(turn.rawResponse),
    rawResponse: turn.rawResponse,
    approvedContext: turn.approvedContext,
    outboundAudit,
    createdAt: turn.createdAt,
  };
}

/**
 * Generates and persists a structured local-tool suggestion turn with strict visual privacy enforcement.
 * - Defaults to `description_only` (0 images, 0 videos sent to model).
 * - Rejects `authorized_still_frames` / `authorized_full_video` unless `visualConsentGranted === true`.
 * - Never makes implicit network calls (uses provided `localTextModel` in tests, `rawModelResponse`, or offline planner).
 */
export async function suggestAstraLocalTools(
  projects: ProjectStore,
  rawInput: AstraSuggestToolsInput,
  options?: { localTextModel?: AstraLocalTextModel },
): Promise<AstraToolSuggestionTurn> {
  const instruction = rawInput.instruction?.trim();
  if (!instruction || instruction.length > 2000) {
    throw new Error("请输入 1–2000 字的本地制作意图说明。");
  }
  const accessMode = AstraMediaAccessModeSchema.parse(
    rawInput.mediaAccessMode ?? "description_only",
  );
  const visualConsentGranted = rawInput.visualConsentGranted === true;
  if (accessMode !== "description_only" && !visualConsentGranted) {
    throw new Error(
      "未授权视觉访问时绝不外发图片或视频：请保持「仅读取文字描述」模式，或先明确勾选视觉访问授权。",
    );
  }

  const ws = projects.openProject(rawInput.projectId);
  const shot = ws.shots.find((item) => item.id === rawInput.shotId);
  if (!shot) throw new Error("镜头不存在");

  const approvedContext = buildShotFeedbackContext(ws, rawInput.shotId);
  const images: AstraModelRequestPayload["images"] = [];
  const videos: AstraModelRequestPayload["videos"] = [];

  if (accessMode === "authorized_still_frames" && visualConsentGranted) {
    const take = resolvePreviewVisualTake(shot, ws.takes);
    if (take && !isVideoMediaPath(take.mediaPath)) {
      const sha = hashConfinedFile(ws.dirPath, take.mediaPath);
      if (sha) images.push({ label: `${shot.title} 静帧`, mediaPath: take.mediaPath, sha256: sha });
    }
  } else if (accessMode === "authorized_full_video" && visualConsentGranted) {
    const take = resolvePreviewVisualTake(shot, ws.takes);
    if (take && isVideoMediaPath(take.mediaPath)) {
      const sha = hashConfinedFile(ws.dirPath, take.mediaPath);
      if (sha) videos.push({ label: `${shot.title} 整段视频`, mediaPath: take.mediaPath, sha256: sha });
    }
  }

  // Hard guard: in description_only mode, zero visual attachments may EVER be constructed.
  if (accessMode === "description_only" && (images.length > 0 || videos.length > 0)) {
    throw new Error("内部安全护栏触发：仅文字描述模式禁止附加任何视觉媒体。");
  }

  const payload: AstraModelRequestPayload = {
    accessMode,
    instruction,
    shotDescriptionJson: approvedContext,
    images,
    videos,
  };

  let modelRawResponse: string;
  let modelLabel: string;
  if (options?.localTextModel) {
    modelRawResponse = await options.localTextModel(payload);
    modelLabel = "local-fake-text-model";
  } else if (rawInput.rawModelResponse?.trim()) {
    modelRawResponse = rawInput.rawModelResponse.trim();
    modelLabel = "imported-structured-response";
  } else {
    const planned = buildOfflineLocalToolSuggestions(ws, shot, instruction);
    modelRawResponse = JSON.stringify(planned, null, 2);
    modelLabel = "local-offline-planner";
  }

  const tools = parseAstraLocalTools(modelRawResponse);
  if (tools.some(t => t.kind === "preview_cut")) {
    const requested = planAstraCut(instruction, shot);
    if (requested && tools.some(t => t.kind === "preview_cut" &&
        (t.trimInSec !== requested.tool.trimInSec || t.trimOutSec !== requested.tool.trimOutSec)))
      throw Error("建议与指定裁切端或时基不符，请重新确认。");
  }
  let parsedAnswer = "";
  try {
    const obj = JSON.parse(
      modelRawResponse
        .trim()
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, ""),
    ) as { answer?: unknown };
    if (typeof obj.answer === "string") parsedAnswer = obj.answer;
  } catch {
    parsedAnswer = "";
  }

  const outboundAudit: AstraOutboundPayloadAudit = {
    accessMode,
    visualConsentGranted,
    sentTextBytes: 0,
    sentImageCount: 0,
    sentVideoCount: 0,
    sentMediaSha256s: [],
    preparedMediaSha256s: [
      ...payload.images.map((item) => item.sha256),
      ...payload.videos.map((item) => item.sha256),
    ],
    outboundNetworkUsed: false,
    modelLabel,
    note: `${describeAstraAccessMode(accessMode)}；仅本地准备文本 ${Buffer.byteLength(approvedContext, "utf8")} 字节，图片 ${payload.images.length} 张，视频 ${payload.videos.length} 段，未外发，未调用在线模型。`,
  };

  const normalizedRaw = JSON.stringify(
    {
      answer:
        parsedAnswer ||
        `已解析 ${tools.length} 项本地工具建议（${describeAstraAccessMode(accessMode)}）。`,
      localTools: tools,
      outboundAudit,
    },
    null,
    2,
  );

  const saved = saveShotFeedbackAiTurn(projects, {
    projectId: rawInput.projectId,
    shotId: rawInput.shotId,
    parentId: null,
    feedbackId: null,
    question: instruction,
    approvedContext,
    approvedConnection: modelLabel,
    approvedRoute: {
      source: "provider",
      sourceId: "local-astra-controlled",
      modelId: modelLabel,
    },
    proposal: null,
    answer: parsedAnswer || outboundAudit.note,
    rawResponse: normalizedRaw,
    ledgerId: null,
    costStatus: "unknown",
  });

  return parseStoredTurn(saved);
}

// Reuse a real, explicitly requested text-only answer. Never trust the model's audit fields.
function fromDirector(turn: ShotFeedbackAiTurn): AstraToolSuggestionTurn | null {
  if (!/^Astra本地工具[：:]/i.test(turn.question.trim()) || turn.feedbackId ||
      turn.attachedFrame || turn.attachedRepairSheet || turn.proposal ||
      turn.approvedRoute.sourceId === "local-astra-controlled") return null;
  const tools = directorTools(turn.rawResponse);
  if (!tools.length) return null;
  return {
    id: turn.id, projectId: turn.projectId, shotId: turn.shotId,
    instruction: turn.question, answer: turn.answer ?? "", tools,
    approvedContext: turn.approvedContext, rawResponse: JSON.stringify({ localTools: tools }),
    createdAt: turn.createdAt,
    outboundAudit: {
      accessMode: "description_only", visualConsentGranted: false, sentTextBytes: 0,
      sentImageCount: 0, sentVideoCount: 0, sentMediaSha256s: [],
      outboundNetworkUsed: true, modelLabel: turn.approvedConnection,
      note: "复用在镜头问答中单独批准的纯文字回复，本地试排不再次外发。原请求字节数未统计。",
    },
  };
}

export function listAstraSuggestionTurns(
  projects: ProjectStore,
  input: { projectId: string; shotId: string },
): AstraToolSuggestionTurn[] {
  return listShotFeedbackAiTurns(projects, input.projectId, input.shotId)
    .map(turn => turn.approvedRoute.sourceId === "local-astra-controlled" ? parseStoredTurn(turn) : fromDirector(turn))
    .filter((turn): turn is AstraToolSuggestionTurn => turn !== null)
    .filter((turn) => turn.tools.length > 0 || turn.outboundAudit.modelLabel.includes("local"))
    .reverse();
}

export function selectAuthorizedTool(projects: ProjectStore, req: AstraRunLocalToolInput) {
  if (req.consentGranted !== true) {
    throw new Error("每个本地工具均需用户单独明确同意后方可执行。");
  }
  if (!Number.isSafeInteger(req.toolIndex) || req.toolIndex < 0) {
    throw new Error("工具序号无效。");
  }
  const ws = projects.openProject(req.projectId);
  const rawTurn = listShotFeedbackAiTurns(projects, req.projectId, req.shotId).find(
    (item) => item.id === req.turnId,
  );
  if (!rawTurn || !rawTurn.rawResponse || rawTurn.approvedContext !== buildShotFeedbackContext(ws, req.shotId)) {
    throw new Error("AI 对话或镜头证据已变化，请重新生成建议并确认。");
  }
  const parsedTurn = rawTurn.approvedRoute.sourceId === "local-astra-controlled" ? parseStoredTurn(rawTurn) : fromDirector(rawTurn);
  if (!parsedTurn) throw new Error("未找到明确授权的工具建议。");
  const tool = parsedTurn.tools[req.toolIndex];
  if (!tool) {
    throw new Error("建议记录中没有此项有效本地工具。");
  }
  const shot = ws.shots.find((item) => item.id === req.shotId);
  if (!shot) throw new Error("镜头不存在");
  if (tool.kind === "preview_cut" || tool.kind === "adjust_speed" || tool.kind === "add_subtitle") {
    if (shot.locked || ws.readOnlyReason) throw new Error("镜头锁定或作品只读，不能试排修改。");
    const source = resolvePreviewVisualTake(shot, ws.takes);
    if (!source) throw new Error("缺少本镜可用素材。");
    const { trimInSec: start, trimOutSec: end } = resolveShotTrimWindow(shot);
    const requested = tool.kind === "preview_cut" ? planAstraCut(rawTurn.question, shot) : null;
    if (tool.kind === "preview_cut" && requested &&
        (requested.tool.trimInSec !== tool.trimInSec || requested.tool.trimOutSec !== tool.trimOutSec))
      throw Error("该建议改变了指定的裁切端或时基，请重新生成建议。");
    if (tool.kind === "preview_cut" && (tool.trimInSec < start || tool.trimOutSec > end ||
        tool.trimOutSec - tool.trimInSec < 0.5 ||
        (source.durationSec != null && source.durationSec > 0 && tool.trimOutSec > source.durationSec))) {
      throw new Error("裁切超过当前素材范围或短于半秒，请修改建议。");
    }
    if (tool.kind === "adjust_speed" && Math.round(tool.playbackRate * 100) / 100 !== tool.playbackRate)
      throw new Error("试排速度只支持两位小数。");
  }
  return { ws, shot, tool, instruction: rawTurn.question, accessMode: parsedTurn.outboundAudit.accessMode };
}
