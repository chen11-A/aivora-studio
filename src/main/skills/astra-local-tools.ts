import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import {
  isVideoMediaPath,
  resolveEffectiveSpeechTake,
  resolvePreviewVisualTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import {
  AstraMediaAccessModeSchema,
  describeAstraAccessMode,
  parseAstraLocalTools,
  type AstraAppliedChange,
  type AstraApplyChangeInput,
  type AstraFieldDiff,
  type AstraLocalTool,
  type AstraLocalToolResult,
  type AstraMediaAccessMode,
  type AstraOutboundPayloadAudit,
  type AstraRunLocalToolInput,
  type AstraSuggestToolsInput,
  type AstraToolSuggestionTurn,
  type AstraUndoChangeInput,
} from "../../shared/types/astra-local-tools";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { resolveEffectiveColorGrade } from "../../shared/types/v24-cinematics";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import {
  applyMcpChange,
  proposeMcpChange,
  rejectMcpChange,
  simulateMcpChangeWorkspace,
  undoMcpChange,
} from "../mcp/mcp-change-review";
import { renderShotSegment } from "../media/export-segment";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { getEpisodePreviewTimeline } from "../media/preview-timeline";
import { renderShotSeamPreview } from "../media/seam-preview";
import { probeLastIncludedVideoTimeSec } from "../media/video-selection-frame";
import type { ProjectStore } from "../storage/project-store";
import {
  buildShotFeedbackContext,
  listShotFeedbackAiTurns,
  saveShotFeedbackAiTurn,
  type ShotFeedbackAiTurn,
} from "../storage/shot-feedback";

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

const MAX_STAGE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const APPROVAL_TTL_MS = 10 * 60_000;

const pendingApprovals = new Map<
  string,
  {
    projectId: string;
    shotId: string;
    turnId: string;
    changeId: string;
    fingerprint: string;
    mediaDigest: string;
    episodeId: string;
    expiresAt: number;
  }
>();

function relevantMedia(ws: ProjectWorkspace, episodeId: string) {
  const takes = ws.shots
    .filter((shot) => shot.episodeId === episodeId)
    .flatMap((shot) => [
      resolvePreviewVisualTake(shot, ws.takes),
      resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take,
    ])
    .filter((take): take is NonNullable<typeof take> => take !== null);
  return [
    ...takes.map((t) => ({ path: t.mediaPath, expected: t.mediaSha256 })),
    ...ws.assets
      .filter((a) => a.mediaPath)
      .map((a) => ({ path: a.mediaPath!, expected: a.mediaSha256 })),
  ];
}

function verifiedMedia(ws: ProjectWorkspace, episodeId: string): string {
  const paths = relevantMedia(ws, episodeId);
  const files = paths.map(({ path: rel, expected }) => {
    const hash = hashConfinedFile(ws.dirPath, rel);
    if (!hash || (expected && hash !== expected)) {
      throw new Error("素材丢失或字节摘要不一致，请重新核对素材。");
    }
    return [rel, hash];
  });
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

function verifiedSource(ws: ProjectWorkspace, episodeId: string): string {
  return createHash("sha256")
    .update(JSON.stringify({ ws, media: verifiedMedia(ws, episodeId) }))
    .digest("hex");
}

function stageMedia(ws: ProjectWorkspace, episodeId: string, destination: string): void {
  const media = [...new Set(relevantMedia(ws, episodeId).map((item) => item.path))];
  let total = 0;
  for (const rel of media) {
    const source = resolveConfinedMediaPath(ws.dirPath, rel);
    if (!source || !rel.startsWith("assets/")) {
      throw new Error("试排素材路径不在作品 assets 中，无法隔离预览。");
    }
    total += statSync(source).size;
    if (total > MAX_STAGE_BYTES) {
      throw new Error("试排素材超过 2 GiB 隔离上限，请缩小工程范围。");
    }
    const target = path.join(destination, ...rel.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    const expected = hashConfinedFile(ws.dirPath, rel);
    copyFileSync(source, target);
    if (!expected || hashConfinedFile(destination, rel) !== expected) {
      throw new Error("复制试排素材期间内容变化，请重新确认。");
    }
  }
}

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
  const win = resolveShotTrimWindow(shot);

  // Trim / cut intent
  const rangeMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:[-~–到至])\s*(\d+(?:\.\d+)?)\s*秒?/);
  if (rangeMatch) {
    const trimInSec = Math.max(0, Number(rangeMatch[1]));
    const trimOutSec = Math.min(60, Number(rangeMatch[2]));
    if (trimOutSec > trimInSec + 0.2) {
      tools.push({ kind: "preview_cut", trimInSec, trimOutSec });
    }
  } else if (/裁切|剪短|去头|去尾|缩减/.test(text)) {
    const start = Number(Math.max(0, win.trimInSec + 0.2).toFixed(2));
    const end = Number(Math.max(start + 0.6, win.trimOutSec - 0.2).toFixed(2));
    tools.push({ kind: "preview_cut", trimInSec: start, trimOutSec: end });
  }

  // Speed adjustment intent
  const speedMatch = text.match(/(?:调速|倍速|加速|减速|速度)[^\d]{0,6}(\d+(?:\.\d+)?)/);
  if (speedMatch) {
    const rate = Math.min(2, Math.max(0.5, Number(speedMatch[1])));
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
    answer: `已根据本镜文字描述（未读取/上传任何画面）整理出 ${tools.length} 项本地受控工具建议；每项均需您单独同意后在本地 FFmpeg 执行预览，确认差异后再决定是否采纳。`,
    localTools: tools.slice(0, 8),
  };
}

function parseStoredTurn(turn: ShotFeedbackAiTurn): AstraToolSuggestionTurn {
  let answer = turn.answer ?? "";
  let outboundAudit: AstraOutboundPayloadAudit = {
    accessMode: "description_only",
    visualConsentGranted: false,
    sentTextBytes: Buffer.byteLength(turn.approvedContext, "utf8"),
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
  const visualConsentGranted = Boolean(rawInput.visualConsentGranted);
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

export function listAstraSuggestionTurns(
  projects: ProjectStore,
  input: { projectId: string; shotId: string },
): AstraToolSuggestionTurn[] {
  return listShotFeedbackAiTurns(projects, input.projectId, input.shotId)
    .map(parseStoredTurn)
    .filter((turn) => turn.tools.length > 0 || turn.outboundAudit.modelLabel.includes("local"))
    .reverse();
}

function selectAuthorizedTool(projects: ProjectStore, req: AstraRunLocalToolInput) {
  if (!req.consentGranted) {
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
  const parsedTurn = parseStoredTurn(rawTurn);
  const tool = parsedTurn.tools[req.toolIndex];
  if (!tool) {
    throw new Error("建议记录中没有此项有效本地工具。");
  }
  const shot = ws.shots.find((item) => item.id === req.shotId);
  if (!shot) throw new Error("镜头不存在");
  return { ws, shot, tool, accessMode: parsedTurn.outboundAudit.accessMode };
}

async function renderIsolatedShotPreview(params: {
  workspace: ProjectWorkspace;
  isolatedDir: string;
  isolatedRel: string;
  episodeId: string;
  shotId: string;
  preferSeam: boolean;
}): Promise<{ mediaPath: string }> {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
    throw new Error(ff.message || "未检测到 FFmpeg，无法生成本地预览。");
  }
  const epShots = params.workspace.shots
    .filter((item) => item.episodeId === params.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const idx = epShots.findIndex((item) => item.id === params.shotId);
  if (idx < 0) throw new Error("试排镜头不存在。");
  const shot = epShots[idx]!;
  const take = resolvePreviewVisualTake(shot, params.workspace.takes);
  if (!take) {
    throw new Error("当前镜头尚未有可用画面版本，无法渲染本地 FFmpeg 预览。");
  }

  const nextShot = idx < epShots.length - 1 ? epShots[idx + 1]! : null;
  const nextTake = nextShot ? resolvePreviewVisualTake(nextShot, params.workspace.takes) : null;
  if (params.preferSeam && nextShot && nextTake) {
    const seam = await renderShotSeamPreview({
      workspace: params.workspace,
      projectDir: params.isolatedDir,
      episodeId: params.episodeId,
      shotId: shot.id,
    });
    if (seam.ok && seam.mediaPath) {
      return { mediaPath: `${params.isolatedRel}/${seam.mediaPath}` };
    }
  }

  const speechTake = resolveEffectiveSpeechTake(
    shot,
    params.workspace.takes,
    params.workspace.assets,
  ).take;
  const epColorGrade =
    params.workspace.episodes.find((e) => e.id === params.episodeId)?.colorGradePreset ?? "none";
  const colorGradePreset = resolveEffectiveColorGrade(epColorGrade, shot.colorGradePreset);
  const outDir = path.join(params.isolatedDir, "preview_out");
  mkdirSync(outDir, { recursive: true });
  const segName = await renderShotSegment({
    dir: outDir,
    index: 0,
    shot,
    take,
    speechTake,
    projectDir: params.isolatedDir,
    aspectRatio: params.workspace.project.aspectRatio,
    ffmpegPath: ff.ffmpegPath,
    ffprobePath: ff.ffprobePath,
    colorGradePreset,
  });
  const segAbs = path.isAbsolute(segName) ? segName : path.join(outDir, segName);
  if (!existsSync(segAbs)) {
    throw new Error("本地 FFmpeg 未输出预览文件。");
  }
  const relInsideIsolated = path.relative(params.isolatedDir, segAbs).replaceAll("\\", "/");
  return { mediaPath: `${params.isolatedRel}/${relInsideIsolated}` };
}

/**
 * Executes ONE individually-consented local tool with strict isolation, drift checks,
 * local FFmpeg rendering, and zero implicit network egress.
 * Mutating tools NEVER write to the project DB until `applyAstraLocalChange` is explicitly confirmed.
 */
export async function runAstraLocalTool(
  projects: ProjectStore,
  req: AstraRunLocalToolInput,
): Promise<AstraLocalToolResult> {
  const { ws, shot, tool, accessMode } = selectAuthorizedTool(projects, req);
  const before = verifiedSource(ws, shot.episodeId);
  const verifyUnchanged = () => {
    if (verifiedSource(projects.openProject(req.projectId), shot.episodeId) !== before) {
      throw new Error("作品或素材在本地处理期间发生变化，请重新确认。");
    }
  };

  if (tool.kind === "read_current_shot") {
    return {
      kind: tool.kind,
      text: buildShotFeedbackContext(ws, req.shotId),
      accessMode,
      message: "已本地读取当前镜文字描述与选版元数据；未外发任何图片或视频。",
    };
  }

  if (tool.kind === "preview_timeline") {
    const timeline = await getEpisodePreviewTimeline({
      workspace: ws,
      episodeId: shot.episodeId,
    });
    verifyUnchanged();
    if (!timeline.ok) throw new Error(timeline.message);
    return {
      kind: tool.kind,
      text: JSON.stringify(timeline.timeline, null, 2),
      accessMode,
      message: "已本地读取整集时间轴与素材时长；未修改工程、未外发媒体。",
    };
  }

  if (tool.kind === "show_keyframe") {
    const take = resolvePreviewVisualTake(shot, ws.takes);
    if (!take) throw new Error("当前镜头没有可用于抽帧的画面版本。");
    const absolute = resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
    if (!absolute || !existsSync(absolute)) {
      throw new Error("当前镜头选版素材文件不存在。");
    }
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
      throw new Error(ff.message || "未检测到 FFmpeg，无法本地抽取关键帧。");
    }
    const dir = path.join(ws.dirPath, ".cache", "seam-previews");
    mkdirSync(dir, { recursive: true });
    const relative = `.cache/seam-previews/astra-frame-${randomUUID()}.png`;
    const out = path.join(ws.dirPath, relative);
    try {
      if (isVideoMediaPath(take.mediaPath)) {
        const win = resolveShotTrimWindow(shot);
        const seek =
          tool.edge === "first"
            ? win.trimInSec
            : await probeLastIncludedVideoTimeSec({
                filePath: absolute,
                ffprobePath: ff.ffprobePath,
                trimInSec: win.trimInSec,
                trimOutSec: win.trimOutSec,
              });
        await runMediaBinary(ff.ffmpegPath, [
          "-hide_banner",
          "-nostdin",
          "-y",
          "-ss",
          String(seek),
          "-i",
          absolute,
          "-frames:v",
          "1",
          "-update",
          "1",
          out,
        ]);
      } else {
        await runMediaBinary(ff.ffmpegPath, [
          "-hide_banner",
          "-nostdin",
          "-y",
          "-i",
          absolute,
          "-frames:v",
          "1",
          "-update",
          "1",
          out,
        ]);
      }
      verifyUnchanged();
    } catch (error) {
      rmSync(out, { force: true });
      throw error;
    }
    return {
      kind: tool.kind,
      mediaPath: relative,
      mediaKind: "image",
      accessMode,
      message: "已由本地 FFmpeg 抽取关键帧仅供作者查看；未发送给文本模型，未出网。",
    };
  }

  if (tool.kind === "render_preview") {
    const isolatedRel = `.cache/seam-previews/astra-preview-${randomUUID()}`;
    const isolated = path.join(ws.dirPath, isolatedRel);
    try {
      mkdirSync(isolated, { recursive: true });
      stageMedia(ws, shot.episodeId, isolated);
      verifyUnchanged();
      const hypothetical: ProjectWorkspace = { ...ws, dirPath: isolated };
      const preview = await renderIsolatedShotPreview({
        workspace: hypothetical,
        isolatedDir: isolated,
        isolatedRel,
        episodeId: shot.episodeId,
        shotId: shot.id,
        preferSeam: tool.scope === "seam",
      });
      verifyUnchanged();
      return {
        kind: tool.kind,
        mediaPath: preview.mediaPath,
        mediaKind: "video",
        accessMode,
        message: "已使用本地 FFmpeg 生成当前镜头隔离预览；未修改作品、未出网。",
      };
    } catch (error) {
      rmSync(isolated, { recursive: true, force: true });
      throw error;
    }
  }

  // Mutating tools: preview_cut | adjust_speed | add_subtitle
  const sessionId = `astra:${req.turnId}`;
  const patch: Record<string, unknown> =
    tool.kind === "preview_cut"
      ? {
          projectId: req.projectId,
          shotId: req.shotId,
          trimInSec: tool.trimInSec,
          trimOutSec: tool.trimOutSec,
        }
      : tool.kind === "adjust_speed"
        ? {
            projectId: req.projectId,
            shotId: req.shotId,
            playbackRate: tool.playbackRate,
          }
        : {
            projectId: req.projectId,
            shotId: req.shotId,
            subtitle: tool.subtitle,
            ...(tool.dialogueCues ? { dialogueCues: tool.dialogueCues } : {}),
          };

  const proposal = proposeMcpChange(projects, req.projectId, sessionId, "shot", patch);
  const isolatedRel = `.cache/seam-previews/astra-work-${randomUUID()}`;
  const isolated = path.join(ws.dirPath, isolatedRel);
  try {
    mkdirSync(isolated, { recursive: true });
    stageMedia(ws, shot.episodeId, isolated);
    verifyUnchanged();

    const simulated = simulateMcpChangeWorkspace(projects, req.projectId, sessionId, proposal.id);
    const hypothetical: ProjectWorkspace = { ...simulated, dirPath: isolated };
    const timeline = await getEpisodePreviewTimeline({
      workspace: hypothetical,
      episodeId: shot.episodeId,
    });
    if (!timeline.ok) throw new Error(timeline.message);

    const preview = await renderIsolatedShotPreview({
      workspace: hypothetical,
      isolatedDir: isolated,
      isolatedRel,
      episodeId: shot.episodeId,
      shotId: shot.id,
      preferSeam: tool.kind === "preview_cut",
    });
    verifyUnchanged();

    const approvalId = randomUUID();
    pendingApprovals.set(approvalId, {
      projectId: req.projectId,
      shotId: req.shotId,
      turnId: req.turnId,
      changeId: proposal.id,
      fingerprint: before,
      mediaDigest: verifiedMedia(ws, shot.episodeId),
      episodeId: shot.episodeId,
      expiresAt: Date.now() + APPROVAL_TTL_MS,
    });

    const diff = proposal.preview as AstraFieldDiff[];
    const actionLabel =
      tool.kind === "preview_cut"
        ? "裁切"
        : tool.kind === "adjust_speed"
          ? "调速"
          : "加字幕";
    return {
      kind: tool.kind,
      mediaPath: preview.mediaPath,
      mediaKind: "video",
      diff,
      text: JSON.stringify({ changes: diff, timeline: timeline.timeline }, null, 2),
      approvalId,
      accessMode,
      message: `已在隔离副本通过本地 FFmpeg 完成「${actionLabel}」试排预览；尚未写入作品、未出网。请作者核对前后差异后决定是否确认采纳。`,
    };
  } catch (error) {
    try {
      rejectMcpChange(projects, req.projectId, sessionId, proposal.id);
    } catch {
      // ignore rollback errors
    }
    rmSync(isolated, { recursive: true, force: true });
    throw error;
  }
}

export function applyAstraLocalChange(
  projects: ProjectStore,
  input: AstraApplyChangeInput,
): { changeId: string; workspace: ProjectWorkspace } {
  const approval = pendingApprovals.get(input.approvalId);
  pendingApprovals.delete(input.approvalId);
  if (
    !approval ||
    approval.expiresAt < Date.now() ||
    approval.projectId !== input.projectId ||
    approval.shotId !== input.shotId ||
    approval.turnId !== input.turnId
  ) {
    throw new Error("本地预览确认令牌不存在或已过期，请重新执行本地试排预览。");
  }
  if (verifiedSource(projects.openProject(input.projectId), approval.episodeId) !== approval.fingerprint) {
    throw new Error("作品或素材在预览后已变化，为防错改已拒绝采纳，请重新试排。");
  }
  applyMcpChange(
    projects,
    input.projectId,
    `astra:${input.turnId}`,
    approval.changeId,
    approval.mediaDigest,
  );
  return {
    changeId: approval.changeId,
    workspace: projects.openProject(input.projectId),
  };
}

export function undoAstraLocalChange(
  projects: ProjectStore,
  input: AstraUndoChangeInput,
): ProjectWorkspace {
  const evidence = projects.withProjectDb(input.projectId, (db) =>
    db.get<{ object_id: string; details_json: string }>(
      `SELECT r.object_id, a.details_json
       FROM mcp_change_reviews r
       JOIN mcp_change_audit a ON a.change_id = r.id AND a.action = 'applied'
       WHERE r.id = ? AND r.origin_project_id = ? AND r.session_id = ? AND r.status = 'applied'`,
      input.changeId,
      input.projectId,
      `astra:${input.turnId}`,
    ),
  );
  if (!evidence) {
    throw new Error("没有可撤销的本地工具变更。");
  }
  const ws = projects.openProject(input.projectId);
  const shot = ws.shots.find((item) => item.id === evidence.object_id);
  const mediaDigest = (JSON.parse(evidence.details_json) as { sourceMediaDigest?: string })
    .sourceMediaDigest;
  if (!shot || !mediaDigest || verifiedMedia(ws, shot.episodeId) !== mediaDigest) {
    throw new Error("关联素材已变化，不能安全自动撤销；请人工核对。");
  }
  undoMcpChange(projects, input.projectId, input.changeId);
  return projects.openProject(input.projectId);
}

export function listAstraLocalChanges(
  projects: ProjectStore,
  input: { projectId: string; turnId: string },
): AstraAppliedChange[] {
  return projects.withProjectDb(input.projectId, (db) =>
    db
      .all<{ id: string; object_id: string; preview_json: string; created_at: string }>(
        `SELECT id, object_id, preview_json, created_at
         FROM mcp_change_reviews
         WHERE origin_project_id = ? AND session_id = ? AND status = 'applied'
         ORDER BY created_at DESC`,
        input.projectId,
        `astra:${input.turnId}`,
      )
      .map((row) => ({
        id: row.id,
        shotId: row.object_id,
        createdAt: row.created_at,
        preview: JSON.parse(row.preview_json) as unknown,
      })),
  );
}
