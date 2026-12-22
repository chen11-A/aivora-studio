import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  isVideoMediaPath,
  resolveActiveVisualTake,
  resolveConfirmedFirstFrameTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import { resolveShotSeamState } from "../../shared/shot-seam-helpers";
import type { ShotVisualQcReport } from "../../shared/types/v3-production";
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

export type ShotVisualReviewResult = {
  ok: boolean;
  cached?: boolean;
  localOnly?: boolean;
  contactSheetPath?: string;
  noteText?: string;
  issues?: string[];
  score?: number | null;
  providerLabel?: string;
  visualQcReport?: ShotVisualQcReport;
  message: string;
};

const VISUAL_REVIEW_PROMPT_VERSION = "vlm-review-v2";

function buildVisionPrompt(params: {
  shotTitle: string;
  visualPrompt: string;
  dialogue: string;
  speaker: string;
  isVideo: boolean;
  localIssues: string[];
}): string {
  const modeHint = params.isVideo
    ? "这是一张按时间顺序抽取并烧录时间码的视频九宫格缩略图（Contact Sheet）。"
    : "这是本镜头的首帧/关键帧静态画面。";
  return [
    `你是专业的 AI 短剧视觉质检师。${modeHint}`,
    `镜头标题：${params.shotTitle}`,
    `预期画面：${params.visualPrompt || "（未填）"}`,
    `台词：${params.dialogue || "（无对白）"} / 说话人：${params.speaker || "（无）"}`,
    params.localIssues.length > 0 ? `本地感知哈希初筛警报：${params.localIssues.join("；")}` : "",
    "请严格依据你实际看到的画面检查以下问题（禁止凭空编造）：",
    "1. 人脸/五官畸变或跨帧变脸；2. 手指/肢体多指残缺或兵器穿模；",
    "3. 服装/伤痕/道具穿帮或消失；4. 人物左右站位跳轴或眼神死盯镜头；",
    "5. 画面字幕/文字乱码污染；6. 若有明确台词或无台词，嘴部开合状态是否合理。",
    '请仅返回严格 JSON：{"score": 0到100整数, "issues": ["发现的问题1"], "summary": "一句话结论与重拍建议"}',
  ]
    .filter(Boolean)
    .join("\n");
}

function parseVisionJson(raw: string): { score: number | null; issues: string[]; summary: string } {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim();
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
      ? obj.issues.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 8)
      : [];
    const summary = typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : "已完成画面审片";
    return { score, issues, summary };
  } catch {
    return { score: null, issues: [], summary: trimmed.slice(0, 320) };
  }
}

function persistShotVisualQcReport(
  projects: ProjectStore,
  projectId: string,
  shotId: string,
  report: ShotVisualQcReport,
): void {
  const ws = projects.openProject(projectId);
  const cur = ws.shots.find((s) => s.id === shotId);
  if (!cur) return;
  const nextSeamState = {
    ...(resolveShotSeamState(cur) ?? {}),
    visualQcReport: report,
  };
  projects.updateShot({
    projectId,
    shotId,
    seamState: nextSeamState,
  });
}

/**
 * M4 3-Layer Visual Continuity QC:
 * 1. Layer-1 Zero-Cost Local `dHash` + RGB Histogram Check: compares video opening frame vs confirmed
 *    first-frame anchor (I2V jump detection) and previous same-scene shot tail frame vs current opening
 *    frame (cross-shot color cast / jump), persisting `visualQcReport` into `shots.seam_state_json`.
 * 2. Layer-2 Contact-Sheet Grid (`contact-sheet.ts` 3x3 timestamped grid).
 * 3. Layer-3 Optional VLM Inspection (`openai-chat` or `gemini-official`) when configured.
 */
export async function inspectShotVisuals(deps: {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  fetcher?: typeof fetch;
  projectId: string;
  shotId: string;
  forceRefresh?: boolean;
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

  const isVideo = Boolean(videoTake?.mediaPath);
  const win = resolveShotTrimWindow(shot);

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
  const cacheDir = path.join(ws.dirPath, ".aivora", "contact-sheets");

  let reviewImgAbs = absPath;
  let reviewMime = targetMedia.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
  let startSec = 0;
  let endSec = Math.max(1, shot.durationSec);

  if (isVideo) {
    try {
      const sheet = await generateContactSheet({
        mediaAbsPath: absPath,
        mediaSha256: sha,
        cacheDir,
        frameCount: 9,
        cols: 3,
        tileWidth: 320,
      });
      reviewImgAbs = sheet.imagePath;
      reviewMime = "image/jpeg";
      startSec = sheet.startSec;
      endSec = sheet.endSec;
    } catch (err) {
      return {
        ok: false,
        message: `抽帧九宫格失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const buildAndSaveQcReport = (issues: string[], summary: string): ShotVisualQcReport => {
    const report: ShotVisualQcReport = {
      firstFrameDHashDistance,
      colorShiftScore,
      flaggedDrift: issues.length > 0,
      issues,
      summary,
      checkedAt: new Date().toISOString(),
    };
    persistShotVisualQcReport(deps.projects, deps.projectId, deps.shotId, report);
    return report;
  };

  if (!deps.forceRefresh) {
    const cachedNote = readCachedVisualNote(cacheDir, {
      mediaSha256: sha,
      startSec,
      endSec,
      promptVersion: VISUAL_REVIEW_PROMPT_VERSION,
    });
    if (cachedNote) {
      const parsed = parseVisionJson(cachedNote.noteText);
      const mergedIssues = [...new Set([...localIssues, ...parsed.issues])];
      const report = buildAndSaveQcReport(mergedIssues, parsed.summary);
      return {
        ok: true,
        cached: true,
        contactSheetPath: reviewImgAbs,
        noteText: parsed.summary,
        issues: mergedIssues,
        score: parsed.score,
        visualQcReport: report,
        message: "已命中本地视觉审片缓存",
      };
    }
  }

  const snap = deps.globalConfig.getSnapshot();
  const binding = snap.routing.script;
  const creds =
    binding && binding.source === "provider"
      ? deps.globalConfig.getProviderCredentials(binding.sourceId)
      : null;
  const canCallVlm = Boolean(
    binding &&
      creds &&
      creds.view.enabled &&
      creds.apiKey.trim() &&
      (creds.view.protocol === "openai-chat" || creds.view.protocol === "gemini-official"),
  );

  if (!canCallVlm) {
    const localSummary =
      localIssues.length > 0
        ? `本地 0 成本感知初筛检出 ${localIssues.length} 项连戏异常`
        : "本地 0 成本首帧 dHash 与同场色彩连续性初筛通过（未配置视觉大模型，仅执行本地像素初筛）";
    const localScore = Math.max(40, 100 - localIssues.length * 22);
    const report = buildAndSaveQcReport(localIssues, localSummary);
    return {
      ok: true,
      localOnly: true,
      contactSheetPath: reviewImgAbs,
      noteText: localSummary,
      issues: localIssues,
      score: localScore,
      providerLabel: "本地 FFmpeg dHash + 色彩初筛（0 成本）",
      visualQcReport: report,
      message: localSummary,
    };
  }

  const proto = creds!.view.protocol;
  const imgBase64 = readFileSync(reviewImgAbs).toString("base64");
  const prompt = buildVisionPrompt({
    shotTitle: shot.title,
    visualPrompt: shot.visualPrompt,
    dialogue: shot.dialogue,
    speaker: shot.speaker,
    isVideo,
    localIssues,
  });

  const fetcher = deps.fetcher ?? fetch;
  try {
    let rawReply = "";
    if (proto === "gemini-official") {
      const cleanBase = creds!.view.baseUrl.replace(/\/+$/, "");
      const modelId = binding!.modelId.replace(/^models\//, "");
      const res = await fetcher(`${cleanBase}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`, {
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
      });
      if (!res.ok) throw new Error(`Gemini 视觉接口返回 HTTP ${res.status}`);
      const json = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      rawReply = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("\n") ?? "";
    } else {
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
    writeCachedVisualNote(cacheDir, {
      mediaSha256: sha,
      startSec,
      endSec,
      promptVersion: VISUAL_REVIEW_PROMPT_VERSION,
      noteText: rawReply,
    });
    const parsed = parseVisionJson(rawReply);
    const mergedIssues = [...new Set([...localIssues, ...parsed.issues])];
    const report = buildAndSaveQcReport(mergedIssues, parsed.summary);
    return {
      ok: true,
      cached: false,
      contactSheetPath: reviewImgAbs,
      noteText: parsed.summary,
      issues: mergedIssues,
      score: parsed.score,
      providerLabel: `${creds!.view.name} · ${binding!.modelId}`,
      visualQcReport: report,
      message: parsed.score !== null ? `视觉审片完成（${parsed.score} 分）` : "视觉审片完成",
    };
  } catch (err) {
    return {
      ok: false,
      contactSheetPath: reviewImgAbs,
      message: `视觉审片请求失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
