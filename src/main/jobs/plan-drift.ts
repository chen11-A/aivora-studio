import { createHash } from "node:crypto";
import { hasRejectedMedia } from "../../shared/rejected-media";
import { captureVisualSpecSnapshot } from "../skills/visual-spec-snapshot";
import { firstFrameCriticalBlock } from "./first-frame-critical-review";
import { staleSpatialReferenceReason } from "./spatial-reference-guard";
import { speechTurnBlockingReason } from "./speech-turn-guard";
import { prepareSpeechTurns } from "./speech-turn-plan";
import { lockedMediaIntegrityErrors } from "./locked-media-integrity";
import { checkTailInput } from "./tail-input-check";
import { hasDialogueAdaptationApproval } from "../storage/dialogue-adaptation-approval";
import { existsSync, readFileSync } from "node:fs";
import { resolveUpstreamAdoptedTakeForShot } from "../../shared/continuity-validator";
import { compileShotContinuityDirectivesSection } from "../providers/cinematic-prompt-builder";
import {
  resolveConfirmedFirstFrameTake,
  resolveShotSpeechVoiceId,
} from "../../shared/media-selection";
import { evaluatePerformanceSheetState } from "../../shared/performance-sheet";
import {
  buildCompactPerformanceBlock,
  buildShotEndFramePrompt,
  compileEffectiveNegativePrompt,
} from "../../shared/prompt-compiler";
import {
  applyMotionOnlyDistillation,
  applyMultiRefSlotHeader,
  resolveSpatialGuideImagePath,
} from "./plan-prompt-shared";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { GenerationPlan } from "../../shared/types/jobs";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { buildAssetPortraitPrompt, injectLockedReferences } from "../providers/ref-image-injector";

export class PlanDriftError extends Error {
  readonly reasons: string[];

  constructor(reasons: string[]) {
    super(formatPlanDriftPauseMessage(reasons));
    this.name = "PlanDriftError";
    this.reasons = reasons;
  }
}

export function formatPlanDriftPauseMessage(reasons: string[]): string {
  const joined = reasons.length > 0 ? reasons.join("、") : "生成参数";
  return `确认后「${joined}」已变更，已暂停本镜（未发送请求、未扣费），请重新确认后再生成。`;
}

/**
 * Compares a confirmed GenerationPlan's locked snapshot against current workspace state
 * right before dispatch. When any input drifted while waiting/queued, returns the exact
 * changed fields so only the affected job pauses instead of charging for stale or unconfirmed params.
 */
export function detectGenerationPlanDrift(
  ws: ProjectWorkspace,
  plan: GenerationPlan,
  options: { multiTurnDispatch?: boolean } = {},
): { drifted: boolean; reasons: string[] } {
  const locked = plan.lockedInput;
  const reasons: string[] = [];
  if (hasRejectedMedia(ws, [locked.firstFrameMediaSha256, locked.lastFrameMediaSha256, locked.referenceVideoMediaSha256, locked.referenceMediaSha256, ...(locked.referenceItems ?? []).map((item) => item.mediaSha256)])) reasons.push("参考素材已被拒绝");

  if (plan.kind !== "speech") {
    const visualShot = plan.assetId && plan.kind === "image" ? null : ws.shots.find((item) => item.id === plan.shotId);
    const currentVisual = captureVisualSpecSnapshot(ws, visualShot);
    if (locked.visualSpecSnapshot ? JSON.stringify(currentVisual) !== JSON.stringify(locked.visualSpecSnapshot) : currentVisual.layers.length > 0) reasons.push("视觉规范或其参考版本");
  }
  reasons.push(...lockedMediaIntegrityErrors(ws.dirPath, locked));

  if (plan.assetId && plan.kind === "image") {
    const asset = ws.assets.find((a) => a.id === plan.assetId);
    if (!asset) {
      return { drifted: true, reasons: ["角色/场景资产已删除"] };
    }
    const curPortrait = buildAssetPortraitPrompt(ws, plan.assetId);
    if (curPortrait.prompt !== locked.finalPrompt.split("\n[视觉规范]")[0]) reasons.push("定妆设定/提示词");
    if (ws.project.aspectRatio !== locked.aspectRatio) reasons.push("画幅比例");
    return { drifted: reasons.length > 0, reasons };
  }

  const shot = ws.shots.find((s) => s.id === plan.shotId);
  if (!shot) {
    return { drifted: true, reasons: ["镜头已删除"] };
  }
  if (plan.kind === "video") { const critical = firstFrameCriticalBlock(ws, shot); if (critical) reasons.push(critical); }

  if (locked.seamContinuationOverride) {
    if (ws.project.aspectRatio !== locked.aspectRatio) {
      reasons.push("画幅比例");
    }
    const verifyMedia = (mediaPath: string | null | undefined, expectedSha: string | null | undefined, label: string) => {
      if (!mediaPath) return;
      const abs = resolveConfinedMediaPath(ws.dirPath, mediaPath);
      if (!abs || !existsSync(abs)) {
        reasons.push(`${label}文件已不存在`);
        return;
      }
      if (expectedSha) {
        const actualSha = createHash("sha256").update(readFileSync(abs)).digest("hex");
        if (actualSha !== expectedSha) reasons.push(`${label}内容已变化`);
      }
    };
    verifyMedia(locked.firstFrameMediaPath, null, "接缝首帧图");
    verifyMedia(locked.lastFrameMediaPath, locked.lastFrameMediaSha256, "接缝尾帧图");
    verifyMedia(locked.referenceMediaPath, locked.referenceMediaSha256, "接缝主参考图");
    verifyMedia(locked.referenceVideoMediaPath, locked.referenceVideoMediaSha256, "接缝尾段视频");
    for (const item of locked.referenceItems ?? []) {
      verifyMedia(item.mediaPath, item.mediaSha256, `参考「${item.label}」`);
    }
    return { drifted: reasons.length > 0, reasons };
  }

  if (plan.kind === "speech") {
    const turnBlock = speechTurnBlockingReason(shot, ws.episodes.find((ep) => ep.id === shot.episodeId)?.scriptText ?? "", ws.assets.filter((asset) => asset.kind === "character").map((asset) => asset.name), hasDialogueAdaptationApproval(ws, shot), options.multiTurnDispatch && Boolean(locked.speechTurns));
    if (turnBlock) reasons.push(turnBlock);
    if (locked.speechTurns) {
      try { if (JSON.stringify(prepareSpeechTurns(shot, ws.assets)) !== JSON.stringify(locked.speechTurns)) reasons.push("逐句角色、台词或声线"); }
      catch { reasons.push("逐句角色或声线未确认"); }
    }
    const curText = shot.dialogue.trim();
    const curVoice = resolveShotSpeechVoiceId(shot, ws.assets);
    if (curText !== locked.finalPrompt) reasons.push("台词");
    if (curVoice !== locked.speechVoice) reasons.push("音色");
    if (!plan.speechStyleSkipped && (shot.speechStyle?.trim() ?? "") !== (locked.speechStyle ?? "")) {
      reasons.push("读法");
    }
    if (shot.speakerStatus === "unconfirmed" || !shot.speaker.trim()) {
      reasons.push("说话人未确认");
    }
    return { drifted: reasons.length > 0, reasons };
  }

  const isEndFrameImage = plan.kind === "image" && (plan.targetRole ?? locked.targetRole) === "end_frame";
  const confirmedFirstFrame =
    plan.kind === "video" || isEndFrameImage
      ? resolveConfirmedFirstFrameTake(shot, ws.takes)
      : null;
  if (staleSpatialReferenceReason({ workspace: ws, shot, kind: plan.kind, isEndFrameImage, firstFrame: confirmedFirstFrame, projectDir: ws.dirPath })) reasons.push("空间机位烘焙参考已过期");
  const firstFrameChanged =
    (plan.kind === "video" || isEndFrameImage) &&
    (confirmedFirstFrame?.mediaPath ?? null) !== locked.firstFrameMediaPath;
  if (firstFrameChanged) {
    reasons.push("首帧图");
  } else if ((plan.kind === "video" || isEndFrameImage) && locked.firstFrameMediaPath) {
    const abs = resolveConfinedMediaPath(ws.dirPath, locked.firstFrameMediaPath);
    if (!abs || !existsSync(abs)) {
      reasons.push("首帧图文件已不存在");
    }
  }

  const curVideoGenMode = shot.videoGenMode ?? "first_frame";
  const curEndFramePath =
    plan.kind === "video" && curVideoGenMode === "first_last"
      ? (shot.endFrameMediaPath ?? null)
      : null;
  const curRefVideoPath =
    plan.kind === "video" && curVideoGenMode === "multimodal_ref"
      ? (shot.referenceVideoPath ?? null)
      : null;

  if (plan.kind === "video") {
    if (locked.videoGenMode && curVideoGenMode !== locked.videoGenMode) {
      reasons.push("视频生成模式");
    }
    if ((locked.lastFrameMediaPath ?? null) !== curEndFramePath) {
      reasons.push("尾帧图");
    }
    if ((locked.referenceVideoMediaPath ?? null) !== curRefVideoPath) {
      reasons.push("参考视频");
    }
    if (
      locked.nativeAudioEnabled !== undefined &&
      (shot.nativeAudioEnabled ?? true) !== locked.nativeAudioEnabled
    ) {
      reasons.push("原生音画开关");
    }
    if (locked.performanceSheetDigest !== undefined) {
      const perfState = evaluatePerformanceSheetState(ws, shot);
      const curPerfDigest =
        shot.performanceSheet && perfState.status === "ready"
          ? `${perfState.currentDigest}:${createHash("sha256")
              .update(`\n${buildCompactPerformanceBlock(shot.performanceSheet)}`)
              .digest("hex")
              .slice(0, 16)}`
          : null;
      if (curPerfDigest !== locked.performanceSheetDigest) {
        reasons.push("单镜表演单");
      }
    }
  }

  const curSpatialGuideImagePath = resolveSpatialGuideImagePath(shot, plan.kind, isEndFrameImage);
  const prepared = injectLockedReferences(
    ws,
    ws.dirPath,
    shot,
    plan.kind === "video" || isEndFrameImage ? (confirmedFirstFrame?.mediaPath ?? null) : null,
    curEndFramePath,
    isEndFrameImage ? "out" : "in",
    curSpatialGuideImagePath,
  );
  if (isEndFrameImage) {
    const curEndPrompt = buildShotEndFramePrompt(ws, shot);
    if (curEndPrompt !== locked.finalPrompt.split("\n[视觉规范]")[0]?.split("\n[本镜连戏编译]")[0]) reasons.push("尾帧提示词");
  } else {
    const lockedBasePrompt =
      (
        (
          (locked.finalPrompt.split("\n[视觉规范]")[0]?.split("\n[本镜连戏编译]")[0] ?? locked.finalPrompt)
            .split("\n[单镜表演单")[0] ?? locked.finalPrompt
        ).split("\n[场记与连戏约束]")[0] ?? locked.finalPrompt
      ).split("\n[镜头导演与音画指令]")[0] ?? locked.finalPrompt;
    const curBasePrompt = applyMultiRefSlotHeader({
      prompt: applyMotionOnlyDistillation(prepared.finalPrompt, shot, plan.kind, Boolean(confirmedFirstFrame), curVideoGenMode, Boolean(curEndFramePath)),
      kind: plan.kind,
      protocol: plan.protocol,
      modelId: plan.modelId,
      videoGenMode: curVideoGenMode,
      orderedReferenceItems: prepared.orderedReferenceItems,
    });
    if (curBasePrompt !== lockedBasePrompt) reasons.push("提示词");
  }
  const curEffectiveNeg = compileEffectiveNegativePrompt(ws, shot, plan.protocol);
  if (curEffectiveNeg !== locked.negativePrompt) reasons.push("反向提示词");
  if (plan.kind === "video" && shot.durationSec !== locked.durationSec) reasons.push("时长");
  if (ws.project.aspectRatio !== locked.aspectRatio) reasons.push("画幅比例");

  // Detect continuity directive or upstream adopted take/trim drift
  if (locked.continuityDirectives !== undefined) {
    const epShots = ws.shots
      .filter((s) => s.episodeId === shot.episodeId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const idx = epShots.findIndex((s) => s.id === shot.id);
    const prevShot = idx > 0 ? epShots[idx - 1]! : null;
    const curDirectives = compileShotContinuityDirectivesSection({ workspace: ws, shot, prevShot,
      target: plan.kind === "image" ? (isEndFrameImage ? "end_frame" : "first_frame") : "video" }).directives;
    if (JSON.stringify(curDirectives) !== JSON.stringify(locked.continuityDirectives)) {
      reasons.push("连戏约束");
    }
  }
  if (
    locked.upstreamAdoptedTake &&
    (locked.upstreamAdoptedTake.usedTailAnchor ||
      locked.upstreamAdoptedTake.seamStatus !== "not_applicable")
  ) {
    const curUp = resolveUpstreamAdoptedTakeForShot(ws, shot, locked.upstreamAdoptedTake.usedTailAnchor);
    const prevUp = locked.upstreamAdoptedTake;
    if (plan.kind === "video" && checkTailInput(ws.dirPath, shot, confirmedFirstFrame, curUp)?.reason)
      reasons.push("上一镜末帧来源或文件已变化");
    if (
      !curUp ||
      curUp.shotId !== prevUp.shotId ||
      curUp.takeId !== prevUp.takeId ||
      curUp.trimInSec !== prevUp.trimInSec ||
      curUp.trimOutSec !== prevUp.trimOutSec ||
      curUp.seamStatus !== prevUp.seamStatus
    ) {
      reasons.push("上一镜采用版本/接缝状态");
    }
  }

  if (prepared.missingRequiredRefs.length > 0) {
    reasons.push("必需参考图缺失");
  }

  const refPathChanged = (prepared.primaryReferenceMediaPath ?? null) !== locked.referenceMediaPath;
  const refShaChanged =
    (prepared.primaryReferenceMediaSha256 ?? null) !== locked.referenceMediaSha256;
  const prevRefSig = (locked.referenceItems ?? [])
    .map((r) => `${r.role}:${r.mediaPath}:${r.mediaSha256}`)
    .join("|");
  const curRefSig = prepared.orderedReferenceItems
    .map((r) => `${r.role}:${r.mediaPath}:${r.mediaSha256}`)
    .join("|");
  const refListChanged = locked.referenceItems !== undefined && prevRefSig !== curRefSig;
  if (
    (refPathChanged || refShaChanged || refListChanged) &&
    !firstFrameChanged &&
    !reasons.includes("首帧图文件已不存在") &&
    !reasons.includes("尾帧图")
  ) {
    reasons.push(locked.firstFrameMediaPath ? "首帧图" : "参考图");
  }

  return { drifted: reasons.length > 0, reasons };
}
