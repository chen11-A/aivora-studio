import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  isVideoMediaPath,
  resolveActiveVisualTake,
  resolveConfirmedFirstFrameTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { ShotVisualQcReport } from "../../shared/types/v3-production";
import { computeVisualReviewInputDigest, visualReviewLedgerDigest } from "../../shared/visual-review-digest";
import type { OAuthManager } from "../auth/auth-manager";
import { consumeAuxiliaryApproval } from "../jobs/auxiliary-approval";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { generateContactSheet, readCachedVisualNote, writeCachedVisualNote } from "./contact-sheet";
import { resolveConfinedMediaPath } from "./media-protocol";
import {
  computeColorShiftScore,
  computeMediaPerceptualSignature,
  hammingDistanceHex64,
} from "./perceptual-frame-hash";
import { sourceScreening } from "./short-occlusion-scan";
import { visualReviewSpec } from "../skills/visual-spec-snapshot";
import { buildVisionPrompt } from "./visual-review-prompt";
import { persistShotVisualReview } from "./visual-review-records";
import { parseVisionJson, requestApprovedVisualReview, resolveVisualReviewConnection } from "./visual-review-transport";

export { readShotVisualReviewStatus } from "./visual-review-records";

export type ShotVisualReviewResult = {
  ok: boolean;
  cached?: boolean;
  localOnly?: boolean;
  contactSheetPath?: string;
  sampleTimesSec?: number[];
  coverage?: import("../../shared/types/v33-export-ipc").FrameReviewCoverage;
  trimInSec?: number;
  trimOutSec?: number;
  inputDigest?: string;
  noteText?: string;
  issues?: string[];
  score?: number | null;
  providerLabel?: string;
  visualQcReport?: ShotVisualQcReport;
  message: string;
};

const VISUAL_REVIEW_PROMPT_VERSION = "vlm-review-v4";

/**
 * M4 + v3.3 Cropped Visual Review:
 * 1. Layer-1 Zero-Cost Local `dHash` + RGB Histogram Check (respecting `trimInSec`/`trimOutSec`).
 * 2. Layer-2 Cropped Contact-Sheet 3x3 Grid strictly over `[trimInSec, trimOutSec]`.
 * 3. Layer-3 Optional VLM Inspection ONLY when explicitly authorized via `approvalId`
 *    (`auxiliary-approval` + `budgeted-fetch`), persisting digest-bound review status.
 */
export async function inspectShotVisuals(deps: {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  oauth?: OAuthManager;
  fetcher?: typeof fetch;
  projectId: string;
  shotId: string;
  candidateTakeId?: string;
  forceRefresh?: boolean;
  observationOnly?: boolean;
  approvalId?: string;
}): Promise<ShotVisualReviewResult> {
  const ws = deps.projects.openProject(deps.projectId);
  const shot = ws.shots.find((s) => s.id === deps.shotId);
  if (!shot) return { ok: false, message: "镜头不存在" };

  const candidate = deps.candidateTakeId === undefined ? null : ws.takes.find(t =>
    t.id === deps.candidateTakeId && t.shotId === shot.id && t.kind === "video" && !t.rejected && t.mediaPath);
  if (deps.candidateTakeId !== undefined && (!candidate || deps.approvalId)) {
    return { ok: false, message: "请选择本镜有效视频候选，仅支持本地初筛。" };
  }
  const activeTake = candidate ?? resolveActiveVisualTake(shot, ws.takes);
  const videoTake = activeTake?.kind === "video" ? activeTake : null;
  const imgTake = resolveConfirmedFirstFrameTake(shot, ws.takes);
  const targetMedia = videoTake?.mediaPath ?? imgTake?.mediaPath ?? null;
  if (!targetMedia || targetMedia.endsWith(".svg")) {
    return { ok: false, message: "当前镜头尚未生成真实图片或视频，无法进行视觉审片。" };
  }
  const absPath = resolveConfinedMediaPath(ws.dirPath, targetMedia);
  if (!absPath || !existsSync(absPath)) {
    return { ok: false, message: "镜头媒体文件不存在，请重新生成或检查文件。" };
  }

  let assertApproval: ReturnType<typeof consumeAuxiliaryApproval> | null = null;
  if (deps.approvalId) {
    try {
      assertApproval = consumeAuxiliaryApproval(
        deps.projects,
        deps.globalConfig,
        {
          kind: "visual",
          projectId: deps.projectId,
          shotId: deps.shotId,
          ...(deps.forceRefresh ? { forceRefresh: true } : {}),
          ...(deps.observationOnly ? { observationOnly: true } : {}),
        },
        deps.approvalId,
      );
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  const spec = visualReviewSpec(ws, shot.id, deps.projects);
  const isVideo = Boolean(videoTake?.mediaPath);
  const win = resolveShotTrimWindow(shot);
  if (candidate && candidate.durationSec && candidate.durationSec + 0.005 < win.trimOutSec) {
    return { ok: false, message: "候选时长不足以覆盖当前裁点，请先核对时长。" };
  }
  const evidencePaths = new Set([absPath]);

  // Layer 1: Zero-cost local 64-bit dHash & RGB shift pre-screen
  let firstFrameDHashDistance: number | null = null;
  let colorShiftScore: number | null = null;
  const localIssues: string[] = [];

  try {
    const curOpeningSig = await computeMediaPerceptualSignature(absPath, {
      seekSec: isVideo ? win.trimInSec : 0,
    });

    if (isVideo && imgTake && !imgTake.mediaPath.endsWith(".svg")) {
      const anchorAbs = resolveConfinedMediaPath(ws.dirPath, imgTake.mediaPath);
      if (anchorAbs && existsSync(anchorAbs)) {
        evidencePaths.add(anchorAbs);
        const anchorSig = await computeMediaPerceptualSignature(anchorAbs);
        firstFrameDHashDistance = hammingDistanceHex64(curOpeningSig.dHashHex, anchorSig.dHashHex);
        colorShiftScore = computeColorShiftScore(curOpeningSig.meanRgb, anchorSig.meanRgb);
        if (firstFrameDHashDistance >= 20) {
          localIssues.push(
            `图生视频首帧跳变（首帧 dHash 距离 ${firstFrameDHashDistance}/64，画面构图与锚定首帧偏离较大）`,
          );
        }
        if (colorShiftScore >= 0.24) {
          localIssues.push(`图生视频首帧严重偏色（色彩偏移 ${Math.round(colorShiftScore * 100)}%）`);
        }
      }
    }

    const epShots = ws.shots
      .filter((s) => s.episodeId === shot.episodeId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const curIdx = epShots.findIndex((s) => s.id === shot.id);
    const prevShot = curIdx > 0 ? epShots[curIdx - 1]! : null;
    if (prevShot && prevShot.sceneId === shot.sceneId) {
      const prevVisual = resolveActiveVisualTake(prevShot, ws.takes);
      if (prevVisual && !prevVisual.mediaPath.endsWith(".svg")) {
        const prevAbs = resolveConfinedMediaPath(ws.dirPath, prevVisual.mediaPath);
        if (prevAbs && existsSync(prevAbs)) {
          evidencePaths.add(prevAbs);
          const prevWin = resolveShotTrimWindow(prevShot);
          const prevSeek = isVideoMediaPath(prevVisual.mediaPath)
            ? Math.max(0, prevWin.trimOutSec - 0.08)
            : 0;
          const prevTailSig = await computeMediaPerceptualSignature(prevAbs, { seekSec: prevSeek });
          const seamShift = computeColorShiftScore(curOpeningSig.meanRgb, prevTailSig.meanRgb);
          if (colorShiftScore === null || seamShift > colorShiftScore) {
            colorShiftScore = seamShift;
          }
          if (seamShift >= 0.28) {
            localIssues.push(
              `同场相邻镜色调跳变（与上一镜「${prevShot.title}」尾帧色差 ${Math.round(seamShift * 100)}%，建议一键自动校色）`,
            );
          }
          if (prevShot.seamTransitionType === "tail_match") {
            const seamDist = hammingDistanceHex64(curOpeningSig.dHashHex, prevTailSig.dHashHex);
            if (firstFrameDHashDistance === null) firstFrameDHashDistance = seamDist;
            if (seamDist >= 18) {
              localIssues.push(`尾帧接龙切点跳帧（接缝 dHash 距离 ${seamDist}/64）`);
            }
          }
        }
      }
    }
  } catch {
    // Non-fatal if probe fails on exotic codecs; proceed to contact sheet
  }

  const sha = sha256FileSyncChunked(absPath);
  if (activeTake?.mediaSha256 && /^[a-f0-9]{64}$/i.test(activeTake.mediaSha256) && activeTake.mediaSha256.toLowerCase() !== sha) {
    return { ok: false, message: candidate ? "候选文件已更换，请重新导入。" : "采用文件已更换，请重新导入并复核。" };
  }
  if (assertApproval && sha !== assertApproval.targetSha) {
    return { ok: false, message: "已确认的审片素材发生变化，请重新预览并确认。" };
  }
  const evidenceHashes = [...evidencePaths].map(
    (file) => [file, file === absPath ? sha : sha256FileSyncChunked(file)] as const,
  );
  const cacheDir = path.join(ws.dirPath, ".aivora", "contact-sheets");
  const initialSnapshot = computeEpisodeExportSnapshotDigest(ws, shot.episodeId);
  const initialAssets = JSON.stringify(ws.assets);

  let reviewImgAbs = absPath;
  let reviewMime = targetMedia.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
  let startSec = isVideo ? win.trimInSec : 0;
  let endSec = isVideo ? win.trimOutSec : Math.max(1, shot.durationSec);
  let sampleTimesSec: number[] = [];
  const scan = isVideo ? await sourceScreening({ file: absPath, start: startSec, end: endSec }, win.playbackRate, localIssues) : null;

  if (isVideo) {
    try {
      const sheet = await generateContactSheet({
        mediaAbsPath: absPath,
        mediaSha256: sha,
        cacheDir,
        startSec: win.trimInSec,
        endSec: win.trimOutSec,
        frameCount: 9,
        relativeFrameTimes: scan?.times,
        cols: 3,
        tileWidth: 320,
        // A pre-existing on-disk sheet is not an approved upload. Render a fresh derivative.
        ...(deps.approvalId ? { renderVersion: `review-${deps.approvalId}` } : {}),
      });
      reviewImgAbs = sheet.imagePath;
      reviewMime = "image/jpeg";
      startSec = sheet.startSec;
      endSec = sheet.endSec;
      if (scan?.coverage) scan.coverage.endSec = endSec;
      sampleTimesSec = sheet.frames.map((frame) => frame.timeSec);
    } catch (err) {
      return {
        ok: false,
        message: `抽帧九宫格失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // Match the digest of the actual bytes passed to the transport, even across token refresh.
  const uploadSha = assertApproval && isVideo ? sha256FileSyncChunked(reviewImgAbs) : sha;
  const snap = deps.globalConfig.getSnapshot();
  const binding = snap.routing.script;
  const creds =
    assertApproval && binding && binding.source === "provider"
      ? deps.globalConfig.getProviderCredentials(binding.sourceId)
      : null;
  const chatGptAccount =
    assertApproval && binding?.source === "oauth" && binding.sourceId === "chatgpt-web"
      ? snap.oauthAccounts.find((item) => item.providerId === "chatgpt-web") ?? null
      : null;
  const baseDigest = computeVisualReviewInputDigest(ws, shot.id, snap) + spec.digestSuffix;
  const inputDigest = candidate
    ? createHash("sha256").update(JSON.stringify([baseDigest, candidate.id, sha])).digest("hex")
    : baseDigest;

  const assertReviewCurrent = (phase: "before" | "after") => {
    assertApproval?.();
    const current = deps.projects.openProject(deps.projectId);
    const currentShot = current.shots.find((item) => item.id === shot.id);
    const currentSnap = deps.globalConfig.getSnapshot();
    const currentBinding = currentSnap.routing.script;
    const currentProvider =
      assertApproval && currentBinding?.source === "provider"
        ? deps.globalConfig.getProviderCredentials(currentBinding.sourceId)
        : null;
    const currentChatGpt =
      assertApproval && currentBinding?.source === "oauth" && currentBinding.sourceId === "chatgpt-web"
        ? currentSnap.oauthAccounts.find((item) => item.providerId === "chatgpt-web") ?? null
        : null;
    if (
      !currentShot ||
      computeVisualReviewInputDigest(current, shot.id, currentSnap) + spec.digestSuffix !== baseDigest ||
      (candidate && !current.takes.some(t => t.id === candidate.id && t.shotId === shot.id && !t.rejected &&
        t.kind === "video" && t.mediaPath === candidate.mediaPath && t.mediaSha256 === candidate.mediaSha256)) ||
      computeEpisodeExportSnapshotDigest(current, shot.episodeId) !== initialSnapshot ||
      currentShot.title !== shot.title ||
      currentShot.visualPrompt !== shot.visualPrompt ||
      visualReviewSpec(current, shot.id, deps.projects).digestSuffix !== spec.digestSuffix ||
      JSON.stringify(current.assets) !== initialAssets ||
      JSON.stringify(currentBinding) !== JSON.stringify(binding) ||
      currentProvider?.view.baseUrl !== creds?.view.baseUrl ||
      currentProvider?.view.protocol !== creds?.view.protocol ||
      currentProvider?.view.updatedAt !== creds?.view.updatedAt ||
      currentProvider?.apiKey !== creds?.apiKey ||
      currentProvider?.view.enabled !== creds?.view.enabled ||
      currentChatGpt?.status !== chatGptAccount?.status ||
      JSON.stringify(currentChatGpt?.models) !== JSON.stringify(chatGptAccount?.models) ||
      currentChatGpt?.accountLabel !== chatGptAccount?.accountLabel ||
      JSON.stringify(currentChatGpt?.catalog?.imageInputs ?? null) !==
        JSON.stringify(chatGptAccount?.catalog?.imageInputs ?? null) ||
      evidenceHashes.some(([file, hash]) => !existsSync(file) || sha256FileSyncChunked(file) !== hash)
    ) {
      throw new Error(
        phase === "before"
          ? "审片输入已变化，本次请求未发送；请重新审片。"
          : "审片期间作品或素材已变化，旧结果未写入；请重新审片。",
      );
    }
  };

  const buildAndSaveQcReport = (
    issues: string[],
    summary: string,
    meta: { localOnly: boolean; score: number | null; providerLabel: string | null },
  ): ShotVisualQcReport => {
    assertReviewCurrent("after");
    const checkedAt = new Date().toISOString();
    const basis = !meta.localOnly && deps.observationOnly
      ? "独立看图，未提供创作说明。发声和口型仍需另核。"
      : spec.label ? spec.label + (meta.localOnly ? "（仅记录版本，未核验风格）。" : "（按规范文字审阅）。") : "";
    const decoratedSummary = basis + (isVideo
      ? `裁后源片抽样（${startSec.toFixed(2)}–${Number(endSec.toFixed(6))} 秒），${scan?.summary ?? ""}最终调色、叠层和声音请另查导出文件。${summary}`
      : `单张画面检查，最终成片仍需人工复核。${summary}`);
    const report: ShotVisualQcReport = {
      firstFrameDHashDistance,
      colorShiftScore,
      flaggedDrift: issues.length > 0,
      issues,
      summary: decoratedSummary,
      checkedAt,
    };
    // A candidate review must never replace the selected take's report.
    if (candidate) return report;
    persistShotVisualReview(deps.projects, deps.projectId, deps.shotId, report, {
      projectId: deps.projectId,
      shotId: deps.shotId,
      inputDigest,
      sampleTimesSec, coverage: scan?.coverage,
      trimInSec: startSec,
      trimOutSec: endSec,
      localOnly: meta.localOnly,
      providerLabel: meta.providerLabel,
      score: meta.score,
      issues,
      summary: decoratedSummary,
      checkedAt,
    });
    return report;
  };

  const prompt = assertApproval?.visionContent ?? buildVisionPrompt({
    observationOnly: deps.observationOnly,
    shotTitle: shot.title,
    visualPrompt: shot.visualPrompt + spec.promptSuffix,
    dialogue: shot.dialogue,
    speaker: shot.speaker,
    isVideo,
    trimRangeLabel: isVideo ? `${startSec.toFixed(2)}–${Number(endSec.toFixed(6))} 秒` : undefined,
  });
  const reviewContext = createHash("sha256")
    .update(
      JSON.stringify({
        snapshot: visualReviewLedgerDigest(ws, shot.id, snap) + spec.digestSuffix,
        prompt,
        binding,
        account: chatGptAccount?.accountLabel,
        evidenceHashes,
        protocol: creds?.view.protocol,
        destination: creds?.view.baseUrl,
      }),
    )
    .digest("hex");
  // Partition cache reuse without changing the existing UNKNOWN duplicate key.
  const cacheContext = createHash("sha256")
    .update(JSON.stringify([reviewContext, assertApproval?.outbound, uploadSha, inputDigest])).digest("hex");
  const promptVersion = `${VISUAL_REVIEW_PROMPT_VERSION}:${cacheContext}`;

  if (!deps.forceRefresh && assertApproval) {
    try { assertReviewCurrent("before"); }
    catch (err) { return { ok: false, message: err instanceof Error ? err.message : String(err) }; }
    const cachedNote = readCachedVisualNote(cacheDir, {
      mediaSha256: sha,
      startSec,
      endSec,
      promptVersion,
    });
    if (cachedNote) {
      const parsed = parseVisionJson(cachedNote.noteText);
      const mergedIssues = [...new Set([...localIssues, ...parsed.issues])];
      const providerLabel =
        binding && chatGptAccount
          ? `ChatGPT (${chatGptAccount.accountLabel || "会员账号"}) · ${binding.modelId}`
          : binding && creds ? `${creds.view.name} · ${binding.modelId}` : null;
      const report = buildAndSaveQcReport(mergedIssues, parsed.summary, {
        localOnly: false,
        score: deps.observationOnly ? null : parsed.score,
        providerLabel,
      });
      return {
        ok: true,
        cached: true,
        localOnly: false,
        contactSheetPath: reviewImgAbs,
        sampleTimesSec, coverage: scan?.coverage,
        trimInSec: startSec,
        trimOutSec: endSec,
        inputDigest,
        noteText: report.summary,
        issues: mergedIssues,
        score: deps.observationOnly ? null : parsed.score,
        providerLabel: providerLabel ?? undefined,
        visualQcReport: report,
        message: "已命中本地视觉审片缓存",
      };
    }
  }

  if (!assertApproval || !deps.approvalId) {
    const localSummary =
      (localIssues.length > 0
        ? `本地初筛有 ${localIssues.length} 项待复核。`
        : "本地首帧与同场色彩初筛未见可检测异常。") + "未调用云端模型，未检查完整动作或最终成片。";
    const providerLabel = "本地 FFmpeg 画面初筛（0 成本）";
    const report = buildAndSaveQcReport(localIssues, localSummary, {
      localOnly: true,
      score: null,
      providerLabel,
    });
    return {
      ok: true,
      localOnly: true,
      contactSheetPath: reviewImgAbs,
      sampleTimesSec, coverage: scan?.coverage,
      trimInSec: startSec,
      trimOutSec: endSec,
      inputDigest,
      noteText: report.summary,
      issues: localIssues,
      score: null,
      providerLabel,
      visualQcReport: report,
      message: localSummary,
    };
  }

  const connection = resolveVisualReviewConnection(binding, chatGptAccount, creds, deps.oauth);
  if (!connection) {
    return { ok: false, message: "已确认的审片连接不可用，未发送画面，请重新选择模型。" };
  }
  try {
    const rawReply = await requestApprovedVisualReview({
      projects: deps.projects,
      globalConfig: deps.globalConfig,
      projectId: deps.projectId,
      shotId: deps.shotId,
      fetcher: deps.fetcher,
      approvalId: deps.approvalId,
      assertApproval,
      assertReviewCurrent,
      connection,
      identity: JSON.stringify({ sha, startSec, endSec, reviewContext }),
      prompt,
      reviewImgAbs,
      reviewMime,
      uploadSha,
    });
    assertReviewCurrent("after");
    writeCachedVisualNote(cacheDir, {
      mediaSha256: sha,
      startSec,
      endSec,
      promptVersion,
      noteText: rawReply,
    });
    const parsed = parseVisionJson(rawReply);
    const mergedIssues = [...new Set([...localIssues, ...parsed.issues])];
    const providerLabel = `${connection.providerName} · ${connection.binding.modelId}`;
    const report = buildAndSaveQcReport(mergedIssues, parsed.summary, {
      localOnly: false,
      score: deps.observationOnly ? null : parsed.score,
      providerLabel,
    });
    return {
      ok: true,
      cached: false,
      localOnly: false,
      contactSheetPath: reviewImgAbs,
      sampleTimesSec, coverage: scan?.coverage,
      trimInSec: startSec,
      trimOutSec: endSec,
      inputDigest,
      noteText: report.summary,
      issues: mergedIssues,
      score: deps.observationOnly ? null : parsed.score,
      providerLabel,
      visualQcReport: report,
      message: deps.observationOnly ? "已记录抽样实见，待对照。" : parsed.score !== null ? `抽样审阅 ${parsed.score} 分，仍待复核` : "抽样完成，仍待复核",
    };
  } catch (err) {
    return {
      ok: false,
      contactSheetPath: reviewImgAbs,
      sampleTimesSec, coverage: scan?.coverage,
      trimInSec: startSec,
      trimOutSec: endSec,
      message: `视觉审片请求失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
