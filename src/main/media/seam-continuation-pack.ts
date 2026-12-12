import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveShotEffectiveZone } from "../../shared/continuity-validator";
import { isVideoMediaPath, resolveActiveVisualTake } from "../../shared/media-selection";
import { evaluateEpisodeScriptSyncStatus, STALE_SCRIPT_GENERATION_MESSAGE } from "../../shared/script-sync";
import {
  compileSeamContinuationPrompt,
  detectPromptContradictions,
  resolveSeamHandoffCompatibility,
} from "../../shared/seam-continuation-planner";
import type {
  ExportSeamFlowPackInput,
  ExportSeamFlowPackResult,
  SeamContinuationCandidate,
} from "../../shared/types/seam-continuation";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { resolveConfinedMediaPath } from "./media-protocol";
import { extractAdoptedHeadFrame, extractAdoptedTailClipSegment } from "./seam-clip-extractor";
import {
  analyzeSeamContinuationTask,
  resolveGroundedSeamReferences,
  upsertSeamCandidateOnNextShot,
} from "./seam-continuation-analysis";
import { extractVideoLastFrame } from "./frame-extractor";

export {
  analyzeSeamContinuationTask,
  resolveGroundedSeamReferences,
  upsertSeamCandidateOnNextShot,
} from "./seam-continuation-analysis";

function sanitizeSeg(raw: string, fallback: string): string {
  const cleaned = Array.from(raw, (ch) => (ch.charCodeAt(0) < 32 ? "_" : ch))
    .join("")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 32);
  return cleaned || fallback;
}

export async function exportSeamContinuationFlowPack(
  deps: { projects: ProjectStore; globalConfig: GlobalConfigStore },
  input: ExportSeamFlowPackInput & { targetDir: string },
): Promise<ExportSeamFlowPackResult> {
  const analysis = await analyzeSeamContinuationTask(deps, input);
  const ws = deps.projects.openProject(input.projectId);
  if (evaluateEpisodeScriptSyncStatus(ws, input.episodeId).isStale) {
    return { ok: false, message: STALE_SCRIPT_GENERATION_MESSAGE };
  }
  if (!analysis.ok) return { ok: false, message: analysis.message ?? "找不到对应接缝" };
  const prevShot = ws.shots.find((s) => s.id === input.prevShotId)!;
  const nextShot = ws.shots.find((s) => s.id === input.nextShotId)!;
  const prevTake = resolveActiveVisualTake(prevShot, ws.takes);
  const nextTake = resolveActiveVisualTake(nextShot, ws.takes);
  const targetShot = input.placement === "replace_prev" ? prevShot : nextShot;
  const { groundedRefs, absPathByAssetId, targetZoneLabel, excludedZoneLabels } =
    resolveGroundedSeamReferences(ws, ws.dirPath, prevShot, nextShot, input.placement);

  const prevZone = resolveShotEffectiveZone(ws, prevShot, "out");
  const excludedPrevFromNext = Boolean(prevZone.zoneLabel && excludedZoneLabels.includes(prevZone.zoneLabel));
  const compat = resolveSeamHandoffCompatibility({
    strategy: input.strategy,
    handoffTarget: input.handoffTarget,
    sameZone: analysis.sameZone,
    excludedPrevFromNext,
    hasPrevVideo: Boolean(prevTake && isVideoMediaPath(prevTake.mediaPath)),
    hasNextVideo: Boolean(nextTake && isVideoMediaPath(nextTake.mediaPath)),
    hasGroundedRefs: groundedRefs.length > 0,
    missingSceneLabel: targetZoneLabel && !groundedRefs.some((r) => r.kind === "scene") ? targetZoneLabel : undefined,
    protocol: analysis.apiProtocol,
    modelId: analysis.apiModelId,
    durationSec: targetShot.durationSec,
  });
  if (compat.blockingReason) return { ok: false, message: compat.blockingReason };

  const prompt =
    input.promptOverride?.trim() ||
    compileSeamContinuationPrompt({
      workspace: ws,
      prevShot,
      nextShot,
      strategy: input.strategy,
      actionBeat: input.actionBeat?.trim() || analysis.defaultActionBeat,
      targetZoneLabel,
      excludedZoneLabels,
      groundedRefs,
    });
  const contradictions = detectPromptContradictions({ prompt, excludedZoneLabels, prevShot, nextShot });
  if (contradictions.length > 0 && !input.allowContradictionOverride) {
    return { ok: false, message: `提示词存在连戏自相矛盾：${contradictions.join("；")}` };
  }

  // Extract all required source assets BEFORE clearing uploadDir so a failed extraction
  // never wipes an existing pack, and switching modes never leaves stale reference files behind.
  const plannedCopies: Array<{ srcAbs: string; destFileName: string }> = [];
  if (compat.includeTailClip && prevTake) {
    const clip = await extractAdoptedTailClipSegment({
      videoAbsPath: resolveConfinedMediaPath(ws.dirPath, prevTake.mediaPath)!,
      projectDir: ws.dirPath,
      aspectRatio: ws.project.aspectRatio,
      trimInSec: analysis.prevTrimInSec,
      trimOutSec: analysis.prevTrimOutSec,
      maxClipSec: 2.0,
    });
    plannedCopies.push({
      srcAbs: resolveConfinedMediaPath(ws.dirPath, clip.mediaPath)!,
      destFileName: "01_上镜采用尾段.mp4",
    });
  }
  if (compat.includePrevTailFrame && prevTake) {
    const tailRes = await extractVideoLastFrame({
      videoAbsPath: resolveConfinedMediaPath(ws.dirPath, prevTake.mediaPath)!,
      projectDir: ws.dirPath,
      aspectRatio: ws.project.aspectRatio,
      seekStartSec: analysis.prevTrimInSec,
      seekEndSec: analysis.prevTrimOutSec,
    });
    plannedCopies.push({
      srcAbs: resolveConfinedMediaPath(ws.dirPath, tailRes.mediaPath)!,
      destFileName: "01_首帧_上镜出点.png",
    });
  }
  if (compat.includeNextHeadFrame && nextTake && isVideoMediaPath(nextTake.mediaPath)) {
    const headRes = await extractAdoptedHeadFrame({
      videoAbsPath: resolveConfinedMediaPath(ws.dirPath, nextTake.mediaPath)!,
      projectDir: ws.dirPath,
      aspectRatio: ws.project.aspectRatio,
      trimInSec: analysis.nextTrimInSec,
    });
    plannedCopies.push({
      srcAbs: resolveConfinedMediaPath(ws.dirPath, headRes.mediaPath)!,
      destFileName: "02_尾帧_下镜入点.png",
    });
  }
  if (compat.includeLockedRefs) {
    groundedRefs.forEach((ref, i) => {
      const abs = absPathByAssetId.get(ref.assetId);
      if (!abs) return;
      const ext = path.extname(abs) || ".png";
      const roleZh = ref.kind === "scene" ? "场景" : ref.kind === "character" ? "角色" : "道具";
      plannedCopies.push({
        srcAbs: abs,
        destFileName: `${String(i + 1).padStart(2, "0")}_${roleZh}_${sanitizeSeg(ref.name, "参考")}${ext}`,
      });
    });
  }

  const folderName = `${sanitizeSeg(ws.project.name, "作品")}_镜${String(analysis.prevShotIndex).padStart(2, "0")}-${String(analysis.nextShotIndex).padStart(2, "0")}_接缝包`;
  const outputDir = path.join(path.resolve(input.targetDir), folderName);
  const uploadDir = path.join(outputDir, "上传素材");
  const dropDir = path.join(outputDir, "回流放入这里");
  // Clean ONLY uploadDir to prevent stale reference images from a previous mode leaking into Flow;
  // never touch dropDir so previously downloaded Flow videos remain intact.
  rmSync(uploadDir, { recursive: true, force: true });
  mkdirSync(uploadDir, { recursive: true });
  mkdirSync(dropDir, { recursive: true });

  const packedFiles: string[] = [];
  for (const item of plannedCopies) {
    const outFile = path.join(uploadDir, item.destFileName);
    copyFileSync(item.srcAbs, outFile);
    packedFiles.push(outFile);
  }

  const promptFilePath = path.join(outputDir, "唯一提示词.txt");
  writeFileSync(promptFilePath, `${prompt}\n`, "utf8");
  const modeLabel =
    input.handoffTarget === "flow_extend" ? "Extend / 尾段续拍"
      : input.handoffTarget === "flow_frames" ? "Frames to Video / 首尾帧"
      : "Ingredients to Video / 多参考图";
  writeFileSync(
    path.join(outputDir, "接缝操作说明.md"),
    [
      `# 接缝补拍包：镜 ${analysis.prevShotIndex} → 镜 ${analysis.nextShotIndex}`,
      `- Flow 对应模式：**${modeLabel}**`,
      "- 提示：**打开 Google Flow 并不等于自动提交生成**；请在 Flow 上传 `上传素材/` 中的全部文件并粘贴 `唯一提示词.txt`，点击生成后将成品 MP4 保存到 `回流放入这里/`。",
      `- 本包已严格过滤排除参考：${excludedZoneLabels.length > 0 ? excludedZoneLabels.join("、") : "无"}`,
    ].join("\n"),
    "utf8",
  );

  const manifestPath = path.join(outputDir, "seam-pack.manifest.json");
  const now = new Date().toISOString();
  const candidateId = `scand_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
  const packedReferenceLabels = compat.includeLockedRefs ? groundedRefs.map((r) => r.name) : [];
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schemaVersion: 1, candidateId, projectId: input.projectId, episodeId: input.episodeId,
      prevShotId: prevShot.id, nextShotId: nextShot.id, strategy: input.strategy, placement: input.placement,
      handoffTarget: input.handoffTarget, referenceLabels: packedReferenceLabels, excludedZoneLabels,
      sourcePrevTakeId: analysis.prevAdoptedTakeId, sourcePrevTrimInSec: analysis.prevTrimInSec, sourcePrevTrimOutSec: analysis.prevTrimOutSec,
      packedFiles: packedFiles.map((f) => path.basename(f)), createdAt: now,
    }, null, 2),
    "utf8",
  );

  const candidate: SeamContinuationCandidate = {
    id: candidateId, prevShotId: prevShot.id, nextShotId: nextShot.id,
    strategy: input.strategy, placement: input.placement, handoffTarget: input.handoffTarget,
    status: "packed_awaiting_manual_flow", prompt,
    actionBeat: input.actionBeat?.trim() || analysis.defaultActionBeat,
    referenceLabels: compat.includeLockedRefs ? groundedRefs.map((r) => r.name) : [],
    excludedZoneLabels, sourcePrevTakeId: analysis.prevAdoptedTakeId,
    sourcePrevTrimInSec: analysis.prevTrimInSec, sourcePrevTrimOutSec: analysis.prevTrimOutSec,
    packDir: outputDir, dropDir, flowUrl: input.flowUrl?.trim() || "https://flow.google.com/",
    candidateTakeId: null, mediaPath: null, mediaSha256: null, durationSec: null, jobId: null,
    createdAt: now, updatedAt: now,
  };
  const nextWs = upsertSeamCandidateOnNextShot(deps.projects, input.projectId, nextShot.id, candidate);
  return {
    ok: true,
    message: `已打包接缝素材（${modeLabel}），等待你在 Flow 点击生成后放回「回流放入这里」；AIVORA 未自动提交或改动原定稿。`,
    candidate, workspace: nextWs, outputDir, dropDir, packedFiles, promptFilePath, manifestPath,
  };
}
