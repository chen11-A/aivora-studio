import { checkSeamFrameReview, resolveSeamAssetTarget } from "./seam-frame-review";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, copyFileSync, mkdirSync, writeFileSync } from "node:fs";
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
import { captureSeamSource, checkSeamSourceSnapshot, seamSourceError } from "../jobs/seam-source";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { resolveConfinedMediaPath } from "./media-protocol";
import { bindSessionSeamDrop } from "./seam-session-bindings";
import { extractSeamReferenceMedia } from "./seam-reference-media";
import {
  analyzeSeamContinuationTask,
  resolveGroundedSeamReferences,
  upsertSeamCandidateOnNextShot,
} from "./seam-continuation-analysis";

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
  const ws = deps.projects.openProject(input.projectId);
  if (evaluateEpisodeScriptSyncStatus(ws, input.episodeId).isStale) {
    return { ok: false, message: STALE_SCRIPT_GENERATION_MESSAGE };
  }
  let source;
  try {
    source = captureSeamSource(ws, input);
  } catch (error) {
    return { ok: false, message: seamSourceError(error) };
  }
  const analysis = await analyzeSeamContinuationTask(deps, input);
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

  // Extract references before creating any output directory.
  const plannedCopies: Array<{ srcAbs: string; destFileName: string; reviewedBytes?: Buffer }> = [];
  if (compat.includePrevTailFrame && !input.frameReview) {
    return { ok: false, message: "请先提取并确认起帧和目标选择。" };
  }
  const { prevTail, nextHead: extractedNextHead, tailClip } = await extractSeamReferenceMedia({
    workspace: ws,
    previous: prevTake && isVideoMediaPath(prevTake.mediaPath) ? { shot: prevShot, take: prevTake } : undefined,
    next: nextTake && isVideoMediaPath(nextTake.mediaPath) ? { shot: nextShot, take: nextTake } : undefined,
    ...compat,
    includeNextHeadFrame: compat.includePrevTailFrame ? input.frameReview?.targetChoice === "next" : compat.includeNextHeadFrame,
    maxClipSec: 2,
  });
  const latest = deps.projects.openProject(input.projectId);
  if (evaluateEpisodeScriptSyncStatus(latest, input.episodeId).isStale) {
    return { ok: false, message: STALE_SCRIPT_GENERATION_MESSAGE };
  }
  const drift = checkSeamSourceSnapshot(latest, source);
  if (drift) return { ok: false, message: drift };
  let nextHead = extractedNextHead;
  if (compat.includePrevTailFrame) {
    const reviewed = checkSeamFrameReview({
      first: prevTail, next: extractedNextHead,
      assetTarget: resolveSeamAssetTarget(latest, input.frameReview?.targetChoice),
      review: input.frameReview, prompt, strategy: input.strategy, placement: input.placement,
    });
    if (!reviewed.ok) return { ok: false, message: reviewed.message };
    nextHead = reviewed.target ?? undefined;
    compat.effectiveVideoGenMode = nextHead ? "first_last" : "first_frame";
    compat.includeNextHeadFrame = Boolean(nextHead);
  }
  for (const [reference, destFileName] of [
    [tailClip, "01_上镜采用尾段.mp4"],
    [prevTail, "01_首帧_上镜出点.png"],
    [nextHead, "02_尾帧_下镜入点.png"],
  ] as const) {
    if (!reference) continue;
    const srcAbs = resolveConfinedMediaPath(ws.dirPath, reference.mediaPath);
    if (!srcAbs) return { ok: false, message: "接缝参考文件不可用，请重新核对。" };
    const reviewedBytes = compat.includePrevTailFrame ? readFileSync(srcAbs) : undefined;
    if (reviewedBytes && createHash("sha256").update(reviewedBytes).digest("hex") !== reference.mediaSha256) {
      return { ok: false, message: "打包期间参考画面发生变化，请重新预览和确认。" };
    }
    plannedCopies.push({ srcAbs, destFileName, reviewedBytes });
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

  const folderName = `${sanitizeSeg(ws.project.name, "作品")}_镜${String(analysis.prevShotIndex).padStart(2, "0")}-${String(analysis.nextShotIndex).padStart(2, "0")}_接缝包_${randomUUID().slice(0, 8)}`;
  const outputDir = path.join(path.resolve(input.targetDir), folderName);
  const uploadDir = path.join(outputDir, "上传素材");
  const dropDir = path.join(outputDir, "回流放入这里");
  // A previous run may hold user-edited files. Never clear or reuse it.
  mkdirSync(path.resolve(input.targetDir), { recursive: true });
  mkdirSync(outputDir);
  mkdirSync(uploadDir);
  mkdirSync(dropDir);

  const packedFiles: string[] = [];
  for (const item of plannedCopies) {
    const outFile = path.join(uploadDir, item.destFileName);
    if (item.reviewedBytes) writeFileSync(outFile, item.reviewedBytes, { flag: "wx" });
    else copyFileSync(item.srcAbs, outFile);
    packedFiles.push(outFile);
  }

  const promptFilePath = path.join(outputDir, "唯一提示词.txt");
  writeFileSync(promptFilePath, `${prompt}\n`, "utf8");
  const modeLabel =
    input.handoffTarget === "flow_extend" ? "Extend / 尾段续拍"
      : input.handoffTarget === "flow_frames" ? (nextHead ? "Frames to Video / 首尾帧" : "Frames to Video / 仅起帧，无目标尾帧")
      : "Ingredients to Video / 多参考图";
  writeFileSync(
    path.join(outputDir, "接缝操作说明.md"),
    [
      `# 接缝补拍包：镜 ${analysis.prevShotIndex} → 镜 ${analysis.nextShotIndex}`,
      `- Flow 对应模式：**${modeLabel}**`,
      "- 提示：**打开 Google Flow 并不等于自动提交生成**；请在 Flow 上传 `上传素材/` 中的全部文件并粘贴 `唯一提示词.txt`，点击生成后将成品 MP4 保存到 `回流放入这里/`。",
      "- 首尾参考取自剪辑采用的镜头画面，包含变速、构图和调色，不包含镜间转场及全片字幕。尾段只带画面，不带项目声音。",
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
      frameReview: compat.includePrevTailFrame ? input.frameReview : undefined,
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
  bindSessionSeamDrop(dropDir, { ...input, candidateId }, deps.projects);
  return {
    ok: true,
    message: `已打包接缝素材（${modeLabel}），等待你在 Flow 点击生成后放回「回流放入这里」；AIVORA 未自动提交或改动原定稿。`,
    candidate, workspace: nextWs, outputDir, dropDir, packedFiles, promptFilePath, manifestPath,
  };
}
