import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  isVideoMediaPath,
  resolveActiveVisualTake,
  resolveConfirmedFirstFrameTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import { resolveShotSeamState } from "../../shared/shot-seam-helpers";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { ModelCenterSnapshot } from "../../shared/types/provider";
import type { ShotVisualQcReport } from "../../shared/types/v3-production";
import type {
  GetShotVisualReviewResult,
  ShotVisualReviewRecordView,
} from "../../shared/types/v33-export-ipc";
import { computeVisualReviewInputDigest } from "../../shared/visual-review-digest";
import type { OAuthManager } from "../auth/auth-manager";
import { completeChatGptResponsesStill } from "../auth/chatgpt-oauth";
import { consumeAuxiliaryApproval } from "../jobs/auxiliary-approval";
import { budgetedTextFetch } from "../jobs/budgeted-fetch";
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
import { buildVisionPrompt } from "./visual-review-prompt";

export type ShotVisualReviewResult = {
  ok: boolean;
  cached?: boolean;
  localOnly?: boolean;
  contactSheetPath?: string;
  sampleTimesSec?: number[];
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

const VISUAL_REVIEW_PROMPT_VERSION = "vlm-review-v3";

function parseVisionJson(raw: string): { score: number | null; issues: string[]; summary: string } {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  const match = /\{[\s\S]*\}/.exec(trimmed);
  if (!match) {
    return { score: null, issues: [], summary: trimmed.slice(0, 320) };
  }
  try {
    const obj = JSON.parse(match[0]) as { score?: unknown; issues?: unknown; summary?: unknown };
    const score =
      typeof obj.score === "number" && Number.isFinite(obj.score)
        ? Math.max(0, Math.min(100, Math.round(obj.score)))
        : null;
    const issues = Array.isArray(obj.issues)
      ? obj.issues
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .slice(0, 8)
      : [];
    const summary =
      typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : "已完成画面审片";
    return { score, issues, summary };
  } catch {
    return { score: null, issues: [], summary: trimmed.slice(0, 320) };
  }
}

function persistShotVisualReview(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
  report: ShotVisualQcReport,
  record: ShotVisualReviewRecordView,
): void {
  const ws = projects.openProject(projectId);
  const cur = ws.shots.find((s) => s.id === shotId);
  if (!cur) return;
  const nextSeamState = {
    ...(resolveShotSeamState(cur) ?? {}),
    visualQcReport: report,
  };
  projects.withProjectDb(projectId, (db) => {
    db.transaction(() => {
      // Update seam_state_json directly so persisting a QC note never mutates shot.durationSec/trims.
      db.run(
        `UPDATE shots SET seam_state_json = ? WHERE id = ?`,
        JSON.stringify(nextSeamState),
        shotId,
      );
      db.run(
        `INSERT INTO shot_visual_review_records
          (project_id, shot_id, input_digest, sample_times_json, trim_in_sec, trim_out_sec,
           local_only, provider_label, score, issues_json, summary, checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, shot_id) DO UPDATE SET
           input_digest = excluded.input_digest,
           sample_times_json = excluded.sample_times_json,
           trim_in_sec = excluded.trim_in_sec,
           trim_out_sec = excluded.trim_out_sec,
           local_only = excluded.local_only,
           provider_label = excluded.provider_label,
           score = excluded.score,
           issues_json = excluded.issues_json,
           summary = excluded.summary,
           checked_at = excluded.checked_at`,
        projectId,
        shotId,
        record.inputDigest,
        JSON.stringify(record.sampleTimesSec),
        record.trimInSec,
        record.trimOutSec,
        record.localOnly ? 1 : 0,
        record.providerLabel,
        record.score,
        JSON.stringify(record.issues),
        record.summary,
        record.checkedAt,
      );
    });
  });
}

export function readShotVisualReviewStatus(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
  models?: ModelCenterSnapshot | null,
): GetShotVisualReviewResult {
  const ws = projects.openProject(projectId);
  const shot = ws.shots.find((s) => s.id === shotId);
  if (!shot) {
    return {
      ok: false,
      record: null,
      currentDigest: "",
      isStale: false,
      staleReason: "镜头不存在",
    };
  }
  const currentDigest = computeVisualReviewInputDigest(ws, shotId, models);
  const row = projects.withProjectDb(projectId, (db) =>
    db.get<Record<string, unknown>>(
      `SELECT * FROM shot_visual_review_records WHERE project_id = ? AND shot_id = ?`,
      projectId,
      shotId,
    ),
  );
  if (!row) {
    const legacy = resolveShotSeamState(shot)?.visualQcReport;
    if (legacy) {
      return {
        ok: true,
        record: {
          projectId,
          shotId,
          inputDigest: "",
          sampleTimesSec: [],
          trimInSec: resolveShotTrimWindow(shot).trimInSec,
          trimOutSec: resolveShotTrimWindow(shot).trimOutSec,
          localOnly: true,
          providerLabel: null,
          score: null,
          issues: legacy.issues ?? [],
          summary: legacy.summary ?? "",
          checkedAt: legacy.checkedAt,
        },
        currentDigest,
        isStale: true,
        staleReason: "旧版审片记录缺少版本摘要绑定，请重新审片以确认当前裁点与素材。",
      };
    }
    return { ok: true, record: null, currentDigest, isStale: false, staleReason: null };
  }

  let sampleTimesSec: number[] = [];
  let issues: string[] = [];
  try {
    const parsedTimes = JSON.parse(String(row.sample_times_json ?? "[]"));
    if (Array.isArray(parsedTimes)) {
      sampleTimesSec = parsedTimes.filter((n): n is number => typeof n === "number" && Number.isFinite(n));
    }
  } catch {
    sampleTimesSec = [];
  }
  try {
    const parsedIssues = JSON.parse(String(row.issues_json ?? "[]"));
    if (Array.isArray(parsedIssues)) {
      issues = parsedIssues.filter((s): s is string => typeof s === "string");
    }
  } catch {
    issues = [];
  }

  const record: ShotVisualReviewRecordView = {
    projectId: String(row.project_id),
    shotId: String(row.shot_id),
    inputDigest: String(row.input_digest ?? ""),
    sampleTimesSec,
    trimInSec: Number(row.trim_in_sec ?? 0),
    trimOutSec: Number(row.trim_out_sec ?? 0),
    localOnly: Number(row.local_only ?? 1) === 1,
    providerLabel: row.provider_label ? String(row.provider_label) : null,
    score: row.score === null || row.score === undefined ? null : Number(row.score),
    issues,
    summary: String(row.summary ?? ""),
    checkedAt: String(row.checked_at ?? ""),
  };
  const isStale = record.inputDigest !== currentDigest;
  return {
    ok: true,
    record,
    currentDigest,
    isStale,
    staleReason: isStale
      ? "视觉审片已过期：镜头内容、选中素材、裁点或模型配置已变更，请重新审片。"
      : null,
  };
}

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
  forceRefresh?: boolean;
  approvalId?: string;
}): Promise<ShotVisualReviewResult> {
  const ws = deps.projects.openProject(deps.projectId);
  const shot = ws.shots.find((s) => s.id === deps.shotId);
  if (!shot) return { ok: false, message: "镜头不存在" };

  const activeTake = resolveActiveVisualTake(shot, ws.takes);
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

  let assertApproval: (() => void) | null = null;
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
        },
        deps.approvalId,
      );
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  const isVideo = Boolean(videoTake?.mediaPath);
  const win = resolveShotTrimWindow(shot);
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

  if (isVideo) {
    try {
      const sheet = await generateContactSheet({
        mediaAbsPath: absPath,
        mediaSha256: sha,
        cacheDir,
        startSec: win.trimInSec,
        endSec: win.trimOutSec,
        frameCount: 9,
        cols: 3,
        tileWidth: 320,
      });
      reviewImgAbs = sheet.imagePath;
      reviewMime = "image/jpeg";
      startSec = sheet.startSec;
      endSec = sheet.endSec;
      sampleTimesSec = sheet.frames.map((frame) => frame.timeSec);
    } catch (err) {
      return {
        ok: false,
        message: `抽帧九宫格失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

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
  const inputDigest = computeVisualReviewInputDigest(ws, shot.id, snap);

  const assertReviewCurrent = (phase: "before" | "after") => {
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
      computeEpisodeExportSnapshotDigest(current, shot.episodeId) !== initialSnapshot ||
      currentShot.title !== shot.title ||
      currentShot.visualPrompt !== shot.visualPrompt ||
      JSON.stringify(current.assets) !== initialAssets ||
      JSON.stringify(currentBinding) !== JSON.stringify(binding) ||
      currentProvider?.view.baseUrl !== creds?.view.baseUrl ||
      currentProvider?.view.protocol !== creds?.view.protocol ||
      currentProvider?.view.updatedAt !== creds?.view.updatedAt ||
      currentProvider?.apiKey !== creds?.apiKey ||
      currentProvider?.view.enabled !== creds?.view.enabled ||
      currentChatGpt?.status !== chatGptAccount?.status ||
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
    const decoratedSummary = isVideo
      ? `裁后源片九帧抽样（${startSec.toFixed(2)}–${endSec.toFixed(2)} 秒），未逐帧检查；关键动作与最终成片仍需人工复核。${summary}`
      : `单张画面检查，最终成片仍需人工复核。${summary}`;
    const report: ShotVisualQcReport = {
      firstFrameDHashDistance,
      colorShiftScore,
      flaggedDrift: issues.length > 0,
      issues,
      summary: decoratedSummary,
      checkedAt,
    };
    persistShotVisualReview(deps.projects, deps.projectId, deps.shotId, report, {
      projectId: deps.projectId,
      shotId: deps.shotId,
      inputDigest,
      sampleTimesSec,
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

  const prompt = buildVisionPrompt({
    shotTitle: shot.title,
    visualPrompt: shot.visualPrompt,
    dialogue: shot.dialogue,
    speaker: shot.speaker,
    isVideo,
    trimRangeLabel: isVideo ? `${win.trimInSec.toFixed(2)}–${win.trimOutSec.toFixed(2)} 秒` : undefined,
  });
  const reviewContext = createHash("sha256")
    .update(
      JSON.stringify({
        snapshot: inputDigest,
        prompt,
        binding,
        evidenceHashes,
        protocol: creds?.view.protocol,
        destination: creds?.view.baseUrl,
      }),
    )
    .digest("hex");
  const promptVersion = `${VISUAL_REVIEW_PROMPT_VERSION}:${reviewContext}`;

  if (!deps.forceRefresh && assertApproval) {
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
        binding && creds ? `${creds.view.name} · ${binding.modelId}` : null;
      const report = buildAndSaveQcReport(mergedIssues, parsed.summary, {
        localOnly: false,
        score: parsed.score,
        providerLabel,
      });
      return {
        ok: true,
        cached: true,
        localOnly: false,
        contactSheetPath: reviewImgAbs,
        sampleTimesSec,
        trimInSec: startSec,
        trimOutSec: endSec,
        inputDigest,
        noteText: report.summary,
        issues: mergedIssues,
        score: parsed.score,
        providerLabel: providerLabel ?? undefined,
        visualQcReport: report,
        message: "已命中本地视觉审片缓存",
      };
    }
  }

  const canCallChatGptStill = Boolean(
    assertApproval &&
      deps.oauth &&
      binding?.source === "oauth" &&
      binding.sourceId === "chatgpt-web" &&
      chatGptAccount?.status === "connected" &&
      chatGptAccount.catalog?.imageInputs &&
      chatGptAccount.models.includes(binding.modelId) &&
      chatGptAccount.catalog.imageInputs[binding.modelId] === "declared",
  );

  const canCallProviderVlm = Boolean(
    assertApproval &&
      binding &&
      creds &&
      creds.view.enabled &&
      creds.apiKey.trim() &&
      (creds.view.protocol === "openai-chat" || creds.view.protocol === "gemini-official"),
  );

  const canCallVlm = canCallChatGptStill || canCallProviderVlm;

  if (!canCallVlm) {
    const localSummary =
      (localIssues.length > 0
        ? `本地初筛检出 ${localIssues.length} 项连戏异常。`
        : "本地首帧与同场色彩初筛未见可检测异常。") + "未调用云端模型，未检查完整动作或最终成片。";
    const providerLabel = "本地 FFmpeg dHash + 色彩初筛（0 成本）";
    const report = buildAndSaveQcReport(localIssues, localSummary, {
      localOnly: true,
      score: null,
      providerLabel,
    });
    return {
      ok: true,
      localOnly: true,
      contactSheetPath: reviewImgAbs,
      sampleTimesSec,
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

  const resolvedProviderName = canCallChatGptStill
    ? `ChatGPT (${chatGptAccount!.accountLabel || "会员账号"})`
    : creds!.view.name;
  const fetcher = budgetedTextFetch({
    projects: deps.projects,
    projectId: deps.projectId,
    shotId: deps.shotId,
    modelId: binding!.modelId,
    providerLabel: resolvedProviderName,
    purpose: "视觉审片",
    prompt,
    identity: JSON.stringify({ sha, startSec, endSec, reviewContext }),
    fetcher: deps.fetcher ?? fetch,
    approvalId: deps.approvalId,
    assertCurrent: () => {
      assertReviewCurrent("before");
      assertApproval?.();
    },
    rateLimit: canCallChatGptStill
      ? {
          protocol: "chatgpt-oauth",
          sourceId: "chatgpt-web",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          capability: "visual_qc",
        }
      : {
          protocol: creds!.view.protocol,
          sourceId: binding!.sourceId,
          baseUrl: creds!.view.baseUrl,
          capability: "visual_qc",
        },
  });

  try {
    let rawReply = "";
    if (canCallChatGptStill) {
      const accessToken = await deps.oauth!.getValidAccessToken("chatgpt-web");
      const frameBytes = new Uint8Array(readFileSync(reviewImgAbs));
      const expectedFrameSha = createHash("sha256").update(frameBytes).digest("hex");
      rawReply = await completeChatGptResponsesStill(
        {
          model: binding!.modelId,
          text: prompt,
          accessToken,
          directory: {
            models: chatGptAccount!.models,
            catalog: chatGptAccount!.catalog!,
            imageInputs: chatGptAccount!.catalog!.imageInputs!,
          },
          frame: frameBytes,
          isApproved: (m, t, frameSha) => {
            assertReviewCurrent("before");
            assertApproval?.();
            return m === binding!.modelId && t === prompt && frameSha === expectedFrameSha;
          },
        },
        fetcher,
      );
    } else if (creds!.view.protocol === "gemini-official") {
      const imgBase64 = readFileSync(reviewImgAbs).toString("base64");
      const cleanBase = creds!.view.baseUrl.replace(/\/+$/, "");
      const modelId = binding!.modelId.replace(/^models\//, "");
      const res = await fetcher(
        `${cleanBase}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": creds!.apiKey },
          body: JSON.stringify({
            contents: [
              {
                role: "user",
                parts: [
                  { text: prompt },
                  { inlineData: { mimeType: reviewMime, data: imgBase64 } },
                ],
              },
            ],
            generationConfig: { temperature: 0.2 },
          }),
          signal: AbortSignal.timeout(45_000),
        },
      );
      if (!res.ok) throw new Error(`Gemini 视觉接口返回 HTTP ${res.status}`);
      const json = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      rawReply = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("\n") ?? "";
    } else {
      const imgBase64 = readFileSync(reviewImgAbs).toString("base64");
      const cleanBase = creds!.view.baseUrl.replace(/\/+$/, "");
      const res = await fetcher(`${cleanBase}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${creds!.apiKey}`,
        },
        body: JSON.stringify({
          model: binding!.modelId,
          temperature: 0.2,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: prompt },
                { type: "image_url", image_url: { url: `data:${reviewMime};base64,${imgBase64}` } },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(45_000),
      });
      if (!res.ok) throw new Error(`视觉审片接口返回 HTTP ${res.status}`);
      const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
      rawReply = json.choices?.[0]?.message?.content ?? "";
    }

    if (!rawReply.trim()) throw new Error("视觉模型返回了空内容");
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
    const providerLabel = `${resolvedProviderName} · ${binding!.modelId}`;
    const report = buildAndSaveQcReport(mergedIssues, parsed.summary, {
      localOnly: false,
      score: parsed.score,
      providerLabel,
    });
    return {
      ok: true,
      cached: false,
      localOnly: false,
      contactSheetPath: reviewImgAbs,
      sampleTimesSec,
      trimInSec: startSec,
      trimOutSec: endSec,
      inputDigest,
      noteText: report.summary,
      issues: mergedIssues,
      score: parsed.score,
      providerLabel,
      visualQcReport: report,
      message: parsed.score !== null ? `视觉审片完成（${parsed.score} 分）` : "视觉审片完成",
    };
  } catch (err) {
    return {
      ok: false,
      contactSheetPath: reviewImgAbs,
      sampleTimesSec,
      trimInSec: startSec,
      trimOutSec: endSec,
      message: `视觉审片请求失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
