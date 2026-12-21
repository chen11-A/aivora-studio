import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveActiveVisualTake, resolveConfirmedFirstFrameTake } from "../../shared/media-selection";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { generateContactSheet, readCachedVisualNote, writeCachedVisualNote } from "./contact-sheet";
import { resolveConfinedMediaPath } from "./media-protocol";

export type ShotVisualReviewResult = {
  ok: boolean;
  cached?: boolean;
  contactSheetPath?: string;
  noteText?: string;
  issues?: string[];
  score?: number | null;
  providerLabel?: string;
  message: string;
};

const VISUAL_REVIEW_PROMPT_VERSION = "vlm-review-v1";

function buildVisionPrompt(params: {
  shotTitle: string;
  visualPrompt: string;
  dialogue: string;
  speaker: string;
  isVideo: boolean;
}): string {
  const modeHint = params.isVideo
    ? "这是一张按时间顺序抽取并烧录时间码的视频九宫格缩略图（Contact Sheet）。"
    : "这是本镜头的首帧/关键帧静态画面。";
  return [
    `你是专业的 AI 短剧视觉质检师。${modeHint}`,
    `镜头标题：${params.shotTitle}`,
    `预期画面：${params.visualPrompt || "（未填）"}`,
    `台词：${params.dialogue || "（无对白）"} / 说话人：${params.speaker || "（无）"}`,
    "请严格依据你实际看到的画面检查以下问题（禁止凭空编造）：",
    "1. 人脸/五官畸变或跨帧变脸；2. 手指/肢体多指残缺或兵器穿模；",
    "3. 服装/伤痕/道具穿帮或消失；4. 人物左右站位跳轴或眼神死盯镜头；",
    "5. 画面字幕/文字乱码污染；6. 若有明确台词或无台词，嘴部开合状态是否合理。",
    '请仅返回严格 JSON：{"score": 0到100整数, "issues": ["发现的问题1"], "summary": "一句话结论与重拍建议"}',
  ].join("\n");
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

/**
 * Wires dormant `contact-sheet.ts` to the user's configured vision-capable LLM route
 * (`openai-chat` or `gemini-official`) for honest VLM visual continuity review.
 * Never fabricates scores when no vision provider is configured or reachable.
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

  if (!deps.forceRefresh) {
    const cachedNote = readCachedVisualNote(cacheDir, {
      mediaSha256: sha,
      startSec,
      endSec,
      promptVersion: VISUAL_REVIEW_PROMPT_VERSION,
    });
    if (cachedNote) {
      const parsed = parseVisionJson(cachedNote.noteText);
      return {
        ok: true,
        cached: true,
        contactSheetPath: reviewImgAbs,
        noteText: parsed.summary,
        issues: parsed.issues,
        score: parsed.score,
        message: "已命中本地视觉审片缓存",
      };
    }
  }

  const snap = deps.globalConfig.getSnapshot();
  const binding = snap.routing.script;
  if (!binding || binding.source !== "provider") {
    return {
      ok: false,
      contactSheetPath: reviewImgAbs,
      message: isVideo
        ? "已生成时间码九宫格；请在「模型中心 → 剧本/对话」绑定支持视觉理解的模型（如 Gemini 或 GPT-4o）以启用自动审片。"
        : "请在「模型中心 → 剧本/对话」绑定支持视觉理解的模型（如 Gemini 或 GPT-4o）以启用自动审片。",
    };
  }
  const creds = deps.globalConfig.getProviderCredentials(binding.sourceId);
  if (!creds || !creds.view.enabled || !creds.apiKey.trim()) {
    return { ok: false, contactSheetPath: reviewImgAbs, message: "剧本/对话模型未启用或缺少 API Key，无法调用视觉审片。" };
  }

  const proto = creds.view.protocol;
  if (proto !== "openai-chat" && proto !== "gemini-official") {
    return {
      ok: false,
      contactSheetPath: reviewImgAbs,
      message: `当前协议（${proto}）不支持图片输入审片，请切换为 Gemini 官方或兼容 OpenAI 视觉对话接口。`,
    };
  }

  const imgBase64 = readFileSync(reviewImgAbs).toString("base64");
  const prompt = buildVisionPrompt({
    shotTitle: shot.title,
    visualPrompt: shot.visualPrompt,
    dialogue: shot.dialogue,
    speaker: shot.speaker,
    isVideo,
  });

  const fetcher = deps.fetcher ?? fetch;
  try {
    let rawReply = "";
    if (proto === "gemini-official") {
      const cleanBase = creds.view.baseUrl.replace(/\/+$/, "");
      const modelId = binding.modelId.replace(/^models\//, "");
      const res = await fetcher(`${cleanBase}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": creds.apiKey },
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
      const cleanBase = creds.view.baseUrl.replace(/\/+$/, "");
      const res = await fetcher(`${cleanBase}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${creds.apiKey}`,
        },
        body: JSON.stringify({
          model: binding.modelId,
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
    return {
      ok: true,
      cached: false,
      contactSheetPath: reviewImgAbs,
      noteText: parsed.summary,
      issues: parsed.issues,
      score: parsed.score,
      providerLabel: `${creds.view.name} · ${binding.modelId}`,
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
