import { gptCatalogEvidence } from "./gpt-catalog-gate";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isEpisodeSubtitleTrackStale } from "../../shared/episode-subtitle-track";
import {
  resolveActiveVisualTake,
  resolveConfirmedFirstFrameTake,
  resolvePreviewVisualTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import { resolveEffectiveSpeechTake } from "../../shared/speech-selection";
import type {
  AuxiliaryActionInput,
  AuxiliaryActionPreview,
} from "../../shared/types/auxiliary-approval";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { allowsProviderUse, isChatGptScriptModel, isMusicProviderModel } from "../../shared/types/provider";
import { CHATGPT_RESOURCE } from "../auth/chatgpt-oauth";
import { buildFinalizedEpisodeTimelinePlan } from "../media/episode-timeline-plan";
import { probeFfmpegStatus } from "../media/ffmpeg-locator";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import {
  buildSubtitleTranslationInput,
  buildSubtitleTranslationSnapshot,
  type SubtitleTranslationSnapshot,
} from "../media/subtitle-translation-input";
import { visualReviewSpec } from "../skills/visual-spec-snapshot";
import { buildVisionPrompt } from "../media/visual-review-prompt";
import { cleanGeminiBase } from "../providers/gemini-http";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { quotePaidAction } from "./budget-pricing";
import { checkOutboundAccess, textOutboundScope, type OutboundBinding, type OutboundScope } from "./outbound-check";

type ApprovalEntry = {
  outbound: OutboundBinding;
  scope: OutboundScope;
  fingerprint: string;
  endpoint: string;
  targetSha?: string;
  visionContent?: string;
  expiresAt: number;
  input: AuxiliaryActionInput;
  subtitleSnapshot?: SubtitleTranslationSnapshot;
};

const APPROVAL_TTL_MS = 5 * 60_000;
const approvals = new Map<string, ApprovalEntry>();

function normalizeApprovalInput<T extends AuxiliaryActionInput>(input: T): T {
  if (input.kind === "translation") {
    const { glossary, shotIds, cueIds, ...required } = input;
    return {
      ...required,
      ...(glossary && Object.keys(glossary).length > 0 ? { glossary } : {}),
      ...(shotIds ? { shotIds } : {}),
      ...(cueIds ? { cueIds } : {}),
    } as T;
  }
  if (input.kind === "visual" && !input.forceRefresh) {
    return { kind: "visual", projectId: input.projectId, shotId: input.shotId,
      ...(input.observationOnly === true ? { observationOnly: true } : {}) } as T;
  }
  return input;
}

function translationMediaHashes(
  ws: ProjectWorkspace,
  episodeId: string,
): Array<[string, string | null]> {
  const shots = ws.shots.filter((shot) => shot.episodeId === episodeId);
  const paths = [
    ...new Set(
      shots.flatMap((shot) =>
        [
          resolveActiveVisualTake(shot, ws.takes) ?? resolvePreviewVisualTake(shot, ws.takes),
          resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take,
        ].flatMap((take) => (take ? [take.mediaPath] : [])),
      ),
    ),
  ];
  return paths.map((rel) => {
    const file = resolveConfinedMediaPath(ws.dirPath, rel);
    return [rel, file && existsSync(file) ? sha256FileSyncChunked(file) : null];
  });
}

function inspectInput(
  projects: ProjectStore,
  config: GlobalConfigStore,
  input: AuxiliaryActionInput,
  subtitleSnapshot?: SubtitleTranslationSnapshot,
  approved?: OutboundBinding,
) {
  const ws = projects.openProject(input.projectId);
  const snap = config.getSnapshot();
  const route =
    input.kind === "music"
      ? { source: "provider" as const, sourceId: input.providerId, modelId: input.modelId }
      : snap.routing.script;
  if (!route) throw new Error("当前辅助任务需要已配置的文本服务。");
  const catalog = input.kind === "music" ? null : gptCatalogEvidence(snap, route, "script", input.kind === "visual");
  const authorize = (content: string, target?: [string, string]) => {
    // Only the target still (or its contact sheet) leaves the machine. Neighbouring
    // frames and audio used to compute timings are local evidence, not uploads.
    const scope = textOutboundScope([content], target
      ? { kinds: ["text", "image"], paths: [target[0]], digests: [target[1]] }
      : undefined);
    return { scope, outbound: checkOutboundAccess(projects, config, input.projectId, route, scope, approved) };
  };

  if (input.kind === "visual" && route?.source === "oauth" && route.sourceId === "chatgpt-web") {
    const account = snap.oauthAccounts.find((item) => item.providerId === "chatgpt-web");
    if (!account || account.status !== "connected" || !account.models.includes(route.modelId)) {
      throw new Error("ChatGPT 账号未连接或所选模型不在账号目录中，请刷新模型目录后重试。");
    }
    if (!isChatGptScriptModel(route.modelId) || account.catalog?.imageInputs?.[route.modelId] !== "declared") {
      throw new Error("当前 ChatGPT 账号目录尚未确认该模型支持图片输入，未发送画面。");
    }
    const shot = ws.shots.find((item) => item.id === input.shotId);
    if (!shot) throw new Error("镜头不存在。");
    const take = resolveActiveVisualTake(shot, ws.takes);
    const first = resolveConfirmedFirstFrameTake(shot, ws.takes);
    const target = take?.kind === "video" ? take : first;
    if (!target || target.mediaPath.endsWith(".svg")) {
      throw new Error("当前镜头没有可审阅的图片或视频。");
    }
    const win = resolveShotTrimWindow(shot);
    const trimRangeLabel = `${win.trimInSec.toFixed(2)}–${win.trimOutSec.toFixed(2)} 秒`;
    const content = buildVisionPrompt({
      observationOnly: input.observationOnly === true,
      shotTitle: shot.title,
      visualPrompt: shot.visualPrompt + visualReviewSpec(ws, shot.id, projects).promptSuffix,
      dialogue: shot.dialogue,
      speaker: shot.speaker,
      isVideo: target.kind === "video",
      trimRangeLabel: target.kind === "video" ? trimRangeLabel : undefined,
    });
    const media =
      target.kind === "video"
        ? `通过 ChatGPT 静帧视觉接口上传所选视频裁后 ${trimRangeLabel} 的 9 帧拼图；不上传音频或整段视频。`
        : "通过 ChatGPT 静帧视觉接口上传当前选定静帧图片；不上传音频。";
    const epShots = ws.shots
      .filter((item) => item.episodeId === shot.episodeId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const prev = epShots[epShots.findIndex((item) => item.id === shot.id) - 1];
    const previous =
      prev && prev.sceneId === shot.sceneId ? resolveActiveVisualTake(prev, ws.takes) : null;
    const paths = [
      ...new Set(
        [target.mediaPath, first?.mediaPath, previous?.mediaPath].filter((item): item is string =>
          Boolean(item),
        ),
      ),
    ];
    const mediaHashes: Array<[string, string]> = paths.map((rel) => {
      const file = resolveConfinedMediaPath(ws.dirPath, rel);
      if (!file || !existsSync(file)) {
        throw new Error("审片素材或参考已丢失，请重新检查。");
      }
      return [rel, sha256FileSyncChunked(file)];
    });
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          input,
          ws,
          route,
          oauth: {
            providerId: account.providerId,
            status: account.status,
            accountLabel: account.accountLabel,
            models: account.models,
            fetchedAt: account.catalog.fetchedAt, imageInputs: account.catalog.imageInputs,
          },
          content,
          mediaHashes,
        }),
      )
      .digest("hex");
    return {
      ...authorize(content, mediaHashes[0]),
      fingerprint,
      content,
      media,
      targetSha: mediaHashes[0]?.[1],
      provider: `ChatGPT (${account.accountLabel || "会员账号"})`,
      endpoint: `${CHATGPT_RESOURCE}/responses`,
      modelId: route.modelId,
      quotedCents: 0,
    };
  }

  if (!route || route.source !== "provider") {
    throw new Error("当前辅助任务需要已配置的文本服务。");
  }
  const creds = config.getProviderCredentials(route.sourceId);
  if (
    !creds?.view.enabled ||
    !creds.apiKey.trim() ||
    !creds.view.models.includes(route.modelId) ||
    !allowsProviderUse(creds.view, input.kind, route.modelId)
  ) {
    throw new Error("模型连接不可用或仅限视频。请重新选择。");
  }
  const base = creds.view.baseUrl.replace(/\/+$/, "");
  const url = new URL(base);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (creds.view.protocol === "gemini-official" && url.protocol !== "https:")
  ) {
    throw new Error("请核对模型连接地址。");
  }

  if (input.kind === "music") {
    if (!isMusicProviderModel(creds.view, input.modelId) || !input.prompt.trim()) {
      throw new Error("请先选择可用的配乐模型并填写配乐需求。");
    }
    const endpoint = new URL("/v1beta/interactions", cleanGeminiBase(base)).toString();
    const { quotedCents } = quotePaidAction({ kind: "music", modelId: input.modelId });
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ input, provider: creds.view, endpoint, quotedCents }))
      .digest("hex");
    return {
      ...authorize(input.prompt.trim()),
      fingerprint,
      content: input.prompt.trim(),
      media: "仅上传配乐需求，不上传作品文件。",
      provider: creds.view.name,
      modelId: input.modelId,
      endpoint,
      quotedCents,
    };
  }

  if (!["openai-chat", "gemini-official"].includes(creds.view.protocol)) {
    throw new Error("辅助任务需要可用的文本服务。");
  }
  const endpoint =
    creds.view.protocol === "gemini-official"
      ? `${base}/v1beta/models/${encodeURIComponent(route.modelId.replace(/^models\//, ""))}:generateContent`
      : `${base}/chat/completions`;

  let content = "";
  let media = "不上传图片、视频或音频";
  let mediaHashes: Array<[string, string]> = [];

  if (input.kind === "translation") {
    if (!subtitleSnapshot) {
      throw new Error("缺少最终字幕时间快照，请重新预览。");
    }
    content = buildSubtitleTranslationInput(
      subtitleSnapshot,
      input.targetLang,
      input.glossary,
      input.shotIds,
      input.cueIds,
    ).prompt;
    media =
      "仅发送预览中的字幕或台词文本；未进入最终字幕轨的对白不会自动加入有时码 SRT。不上传图片、视频或音频。";
  } else {
    const shot = ws.shots.find((item) => item.id === input.shotId);
    if (!shot) throw new Error("镜头不存在。");
    const take = resolveActiveVisualTake(shot, ws.takes);
    const first = resolveConfirmedFirstFrameTake(shot, ws.takes);
    const target = take?.kind === "video" ? take : first;
    if (!target || target.mediaPath.endsWith(".svg")) {
      throw new Error("当前镜头没有可审阅的图片或视频。");
    }
    const win = resolveShotTrimWindow(shot);
    const trimRangeLabel = `${win.trimInSec.toFixed(2)}–${win.trimOutSec.toFixed(2)} 秒`;
    content = buildVisionPrompt({
      observationOnly: input.kind === "visual" && input.observationOnly === true,
      shotTitle: shot.title,
      visualPrompt: shot.visualPrompt + visualReviewSpec(ws, shot.id, projects).promptSuffix,
      dialogue: shot.dialogue,
      speaker: shot.speaker,
      isVideo: target.kind === "video",
      trimRangeLabel: target.kind === "video" ? trimRangeLabel : undefined,
    });
    media =
      target.kind === "video"
        ? `上传所选视频裁后 ${trimRangeLabel} 的 9 帧拼图；不上传音频或整段视频。`
        : "上传当前选定图片；不上传音频。";
    const epShots = ws.shots
      .filter((item) => item.episodeId === shot.episodeId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const prev = epShots[epShots.findIndex((item) => item.id === shot.id) - 1];
    const previous =
      prev && prev.sceneId === shot.sceneId ? resolveActiveVisualTake(prev, ws.takes) : null;
    const paths = [
      ...new Set(
        [target.mediaPath, first?.mediaPath, previous?.mediaPath].filter((item): item is string =>
          Boolean(item),
        ),
      ),
    ];
    mediaHashes = paths.map((rel) => {
      const file = resolveConfinedMediaPath(ws.dirPath, rel);
      if (!file || !existsSync(file)) {
        throw new Error("审片素材或参考已丢失，请重新检查。");
      }
      return [rel, sha256FileSyncChunked(file)];
    });
  }

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        input,
        ws,
        route,
        provider: creds.view, catalog,
        content,
        mediaHashes,
        subtitleSnapshot,
        translationMedia:
          input.kind === "translation" ? translationMediaHashes(ws, input.episodeId) : null,
      }),
    )
    .digest("hex");

  const quote = quotePaidAction({
    kind: "text",
    modelId: route.modelId,
    inputChars: content.length,
    maxOutputTokens: 4096,
  });

  return {
    ...authorize(content, mediaHashes[0]),
    fingerprint,
    content,
    media,
    targetSha: mediaHashes[0]?.[1],
    provider: creds.view.name,
    endpoint,
    modelId: route.modelId,
    quotedCents: quote.quotedCents,
  };
}

function prepareWithSnapshot(
  projects: ProjectStore,
  config: GlobalConfigStore,
  rawInput: AuxiliaryActionInput,
  subtitleSnapshot?: SubtitleTranslationSnapshot,
  approved?: OutboundBinding,
): AuxiliaryActionPreview {
  const input = normalizeApprovalInput(rawInput);
  const details = inspectInput(projects, config, input, subtitleSnapshot, approved);
  const approvalId = randomUUID();
  const expiresAt = Date.now() + APPROVAL_TTL_MS;
  for (const [id, entry] of approvals) {
    if (entry.expiresAt <= Date.now()) approvals.delete(id);
  }
  approvals.set(approvalId, {
    scope: details.scope,
    outbound: details.outbound,
    fingerprint: details.fingerprint,
    visionContent: input.kind === "visual" ? details.content : undefined,
    endpoint: details.endpoint,
    targetSha: "targetSha" in details ? details.targetSha : undefined,
    expiresAt,
    input: structuredClone(input),
    subtitleSnapshot,
  });
  return {
    approvalId,
    kind: input.kind,
    provider: details.provider,
    modelId: details.modelId,
    endpoint: details.endpoint,
    content: details.content,
    media: details.media,
    quotedCents: details.quotedCents,
    billingSource: details.outbound.source === "oauth" ? "membership" : "api",
    costNote: details.outbound.source === "oauth" ? "使用当前 ChatGPT 套餐，剩余额度与限时资格未知。仅本次读图，不含生图或编辑。"
      : input.kind === "visual"
        ? "仅文本预占估算，读图另计。赠金抵扣未核实，可能使用实付。"
        : input.kind === "music"
          ? "本地预算预占不代表实付金额。未核实赠金抵扣，确认后可能产生实际扣费。"
          : "预占估算，实际费用以供应商账单为准。",
    expiresAt,
  };
}

async function prepareSubtitleApproval(
  projects: ProjectStore,
  config: GlobalConfigStore,
  input: Extract<AuxiliaryActionInput, { kind: "translation" }>,
): Promise<AuxiliaryActionPreview> {
  const ws = projects.openProject(input.projectId);
  const before = JSON.stringify({ ws, files: translationMediaHashes(ws, input.episodeId) });
  const episode = ws.episodes.find((ep) => ep.id === input.episodeId);
  if (isEpisodeSubtitleTrackStale(ws, episode)) {
    throw new Error("整集字幕与当前剪辑不一致，请先核对并重新绑定字幕，再进行翻译。");
  }
  const binding = config.getSnapshot().routing.script;
  if (!binding || binding.source !== "provider") throw new Error("翻译需要已配置的文本服务。");
  const access = checkOutboundAccess(projects, config, input.projectId, binding, { kinds: ["text"] });
  const ff = await probeFfmpegStatus();
  if (!ff.ffprobePath) {
    throw new Error("缺少 FFprobe，无法生成最终字幕时间预览。");
  }
  const plan = await buildFinalizedEpisodeTimelinePlan({
    workspace: ws,
    projectDir: ws.dirPath,
    episodeId: input.episodeId,
    ffprobePath: ff.ffprobePath,
  });
  const latest = projects.openProject(input.projectId);
  if (before !== JSON.stringify({ ws: latest, files: translationMediaHashes(latest, input.episodeId) })) {
    throw new Error("字幕或素材在计算期间已变化，请重新预览。");
  }
  const snapshot = buildSubtitleTranslationSnapshot(
    ws,
    input.episodeId,
    plan,
    previewTimelineSnapshotKey(ws, input.episodeId),
  );
  return prepareWithSnapshot(projects, config, input, snapshot, access);
}

export function prepareAuxiliaryAction<T extends AuxiliaryActionInput>(
  projects: ProjectStore,
  config: GlobalConfigStore,
  input: T,
): T extends { kind: "translation" } ? Promise<AuxiliaryActionPreview> : AuxiliaryActionPreview {
  if (input.kind === "translation") {
    return prepareSubtitleApproval(
      projects,
      config,
      input,
    ) as T extends { kind: "translation" }
      ? Promise<AuxiliaryActionPreview>
      : AuxiliaryActionPreview;
  }
  return prepareWithSnapshot(projects, config, input) as T extends { kind: "translation" }
    ? Promise<AuxiliaryActionPreview>
    : AuxiliaryActionPreview;
}

export function consumeAuxiliaryApproval(
  projects: ProjectStore,
  config: GlobalConfigStore,
  rawInput: AuxiliaryActionInput,
  approvalId?: string,
): (() => void) & Pick<ApprovalEntry, "subtitleSnapshot" | "endpoint" | "targetSha" | "outbound" | "scope" | "visionContent"> {
  const input = normalizeApprovalInput(rawInput);
  const record = approvalId ? approvals.get(approvalId) : undefined;
  if (
    !approvalId ||
    !record ||
    record.expiresAt <= Date.now() ||
    !isDeepStrictEqual(record.input, input)
  ) {
    throw new Error("请先查看模型、目的地、内容与费用并明确确认。审批不存在或已过期。");
  }
  approvals.delete(approvalId);
  const assertCurrent = () => {
    if (
      record.expiresAt <= Date.now() ||
      inspectInput(projects, config, record.input, record.subtitleSnapshot, record.outbound).fingerprint !==
        record.fingerprint || record.expiresAt <= Date.now()
    ) {
      throw new Error("内容、媒体或模型连接已变化，请重新查看并确认。");
    }
  };
  assertCurrent();
  return Object.assign(assertCurrent, {
    scope: record.scope,
    outbound: record.outbound,
    subtitleSnapshot: record.subtitleSnapshot,
    endpoint: record.endpoint,
    targetSha: record.targetSha,
    visionContent: record.visionContent,
  });
}
