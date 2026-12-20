import { effectiveEpisodeSubtitleCues, isEpisodeSubtitleTrackStale } from "./episode-subtitle-track";
import { evaluateEpisodeScriptSyncStatus, SCRIPT_STALE_ISSUE_SHOT_ID } from "./script-sync";
import type { Asset, PreservedNativeAudio, ProjectWorkspace, Shot, Take } from "./types/domain";

const VIDEO_EXTS = [".mp4", ".webm", ".mov", ".m4v", ".mkv"];
const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".svg"];
const AUDIO_EXTS = [".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"];

function hasExt(path: string | null | undefined, exts: string[]): boolean {
  if (!path) return false;
  const clean = path.split("?")[0]?.toLowerCase() ?? "";
  return exts.some((ext) => clean.endsWith(ext));
}

export function isVideoMediaPath(path: string | null | undefined): boolean {
  return hasExt(path, VIDEO_EXTS);
}

export function isImageMediaPath(path: string | null | undefined): boolean {
  return hasExt(path, IMAGE_EXTS);
}

export function isAudioMediaPath(path: string | null | undefined): boolean {
  return hasExt(path, AUDIO_EXTS);
}

export function isSvgPlaceholderPath(path: string | null | undefined): boolean {
  if (!path) return false;
  return path.startsWith("data:image/svg") || path.toLowerCase().endsWith(".svg");
}

/**
 * Confirmed visual take selector for formal generation, continuity tail extraction,
 * content QC, and formal MP4 delivery.
 * ONLY returns an explicitly selected take (`selectedVideoTakeId` / `selectedImageTakeId`);
 * NEVER silently promotes an unconfirmed candidate take.
 */
export function resolveActiveVisualTake(shot: Shot, takes: Take[]): Take | null {
  const shotTakes = takes.filter((t) => t.shotId === shot.id);
  if (shot.selectedVideoTakeId) {
    const video = shotTakes.find((t) => t.id === shot.selectedVideoTakeId && t.kind === "video");
    if (video) return video;
  }
  if (shot.selectedImageTakeId) {
    const img = shotTakes.find((t) => t.id === shot.selectedImageTakeId && t.kind === "image");
    if (img) return img;
  }
  return null;
}

/**
 * Preview / rough-cut visual take selector for Storyboard/Editor playback and preview-mode
 * rough-cut exports. Prefers the confirmed take, and falls back to candidates only for preview
 * so unconfirmed shots never block rough playback or preview exports.
 */
export function resolvePreviewVisualTake(shot: Shot, takes: Take[]): Take | null {
  const confirmed = resolveActiveVisualTake(shot, takes);
  if (confirmed) return confirmed;
  const shotTakes = takes.filter((t) => t.shotId === shot.id);
  const byLatest = (kind: "video" | "image") =>
    shotTakes
      .filter((t) => t.kind === kind)
      .sort((a, b) => b.versionNumber - a.versionNumber)[0] ?? null;
  return (
    shotTakes.find((t) => t.kind === "video" && t.isSelected) ??
    shotTakes.find((t) => t.kind === "image" && t.isSelected) ??
    byLatest("video") ??
    byLatest("image")
  );
}

/**
 * Resolves the explicitly confirmed raster first-frame image for image-to-video generation,
 * external-pack export, and performance-sheet grounding.
 * NEVER returns a `.mp4` video take, `.svg` placeholder card, or unconfirmed candidate image.
 */
export function resolveConfirmedFirstFrameTake(shot: Shot, takes: Take[]): Take | null {
  if (!shot.selectedImageTakeId) return null;
  return (
    takes.find(
      (t) =>
        t.id === shot.selectedImageTakeId &&
        t.shotId === shot.id &&
        t.kind === "image" &&
        !isSvgPlaceholderPath(t.mediaPath),
    ) ?? null
  );
}

export function resolveSelectedSpeechTake(shot: Shot, takes: Take[]): Take | null {
  if (!shot.selectedSpeechTakeId) return null;
  return (
    takes.find((t) => t.id === shot.selectedSpeechTakeId && t.shotId === shot.id && t.kind === "speech") ??
    null
  );
}

/**
 * Single source of truth for a shot's non-destructive trim window (`trimInSec` ~ `trimOutSec`).
 * Used identically by Storyboard, Editor timeline playback, subtitle timing, and FFmpeg export.
 */
export function resolveShotTrimWindow(
  shot: Pick<Shot, "durationSec" | "trimInSec" | "trimOutSec"> & {
    playbackRate?: number;
    freezeTailSec?: number;
  },
): {
  trimInSec: number;
  trimOutSec: number;
  sourceDurationSec: number;
  playbackRate: number;
  freezeTailSec: number;
  activePlaybackSec: number;
  effectiveDurationSec: number;
  isTrimmed: boolean;
} {
  const rawIn = Math.max(0, Number(shot.trimInSec ?? 0));
  const rawOut = Number(shot.trimOutSec ?? 0);
  const baseDur = Math.max(0.5, Number(shot.durationSec ?? 3));
  const endSec = rawOut > rawIn + 0.2 ? rawOut : rawIn + baseDur;
  const sourceDurationSec = Number(Math.max(0.5, endSec - rawIn).toFixed(2));
  const rawRate = Number(shot.playbackRate ?? 1);
  const playbackRate = Number(
    Math.max(0.5, Math.min(2, Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1)).toFixed(2),
  );
  const rawFreeze = Number(shot.freezeTailSec ?? 0);
  const freezeTailSec = Number(
    Math.max(0, Math.min(3, Number.isFinite(rawFreeze) ? rawFreeze : 0)).toFixed(2),
  );
  const activePlaybackSec = Number(Math.max(0.5, sourceDurationSec / playbackRate).toFixed(2));
  const effectiveDurationSec = Number(Math.max(0.5, activePlaybackSec + freezeTailSec).toFixed(2));
  const isTrimmed = rawIn > 0.01 || (rawOut > 0.01 && Math.abs(rawOut - rawIn - baseDur) > 0.05);
  return {
    trimInSec: Number(rawIn.toFixed(2)),
    trimOutSec: Number((rawIn + sourceDurationSec).toFixed(2)),
    sourceDurationSec,
    playbackRate,
    freezeTailSec,
    activePlaybackSec,
    effectiveDurationSec,
    isTrimmed,
  };
}

export type ShotVisualFreshness = {
  state: "missing" | "stale" | "ready";
  label: string;
};

/**
 * Pure local (0-token) impact detector: tells the user whether a shot needs a new
 * first-frame/video after editing its prompt or changing its confirmed reference assets.
 */
export function evaluateShotVisualStatus(
  shot: Shot,
  takes: Take[],
  assets: Asset[],
): ShotVisualFreshness {
  const take = resolveActiveVisualTake(shot, takes);
  if (!take) {
    return { state: "missing", label: "缺画面" };
  }
  const snap = (take.promptSnapshot ?? "").trim();
  const curPrompt = shot.visualPrompt.trim();
  if (curPrompt && snap && !snap.includes(curPrompt)) {
    return { state: "stale", label: "设定已改·待更新" };
  }
  for (const assetId of shot.characterAssetIds) {
    const asset = assets.find((a) => a.id === assetId);
    if (asset && asset.lockedRef && snap && !snap.includes(asset.name)) {
      return { state: "stale", label: "参考已变·待更新" };
    }
  }
  return { state: "ready", label: "已就绪" };
}

export function resolveShotSpeechVoiceId(
  shot: Pick<Shot, "speaker" | "speakerAssetId">,
  assets: Asset[],
): string {
  if (shot.speakerAssetId) {
    const byId = assets.find((a) => a.id === shot.speakerAssetId && a.kind === "character");
    if (byId?.voiceId) return byId.voiceId;
  }
  const speaker = shot.speaker.trim();
  if (speaker) {
    const matched = assets.find((a) => a.kind === "character" && a.name.trim() === speaker);
    if (matched?.voiceId) return matched.voiceId;
  }
  return "alloy";
}

export const PRESERVED_ORIGINAL_AUDIO_PREFIX = "[orig-video-audio]";

export function buildPreservedOriginalAudioSnapshot(
  dialogue: string,
  opts?: { sourceSpeechTakeId?: string | null; sourceVoiceId?: string | null },
): string {
  const mixTag = opts?.sourceSpeechTakeId ? `:mix:${opts.sourceSpeechTakeId}` : "";
  const prefix = `[orig-video-audio${mixTag}]`;
  const clean = dialogue.trim();
  if (!clean) return prefix;
  const body = opts?.sourceSpeechTakeId && opts?.sourceVoiceId ? buildSpeechSnapshot(clean, opts.sourceVoiceId) : clean;
  return `${prefix} ${body}`;
}

export function parsePreservedOriginalAudioSnapshot(raw: string | null | undefined): {
  isPreservedOriginal: boolean;
  isMixedWithSpeech: boolean;
  sourceSpeechTakeId: string | null;
  sourceVoiceId: string | null;
  capturedDialogue: string;
} {
  const trimmed = (raw ?? "").trim();
  const match = trimmed.match(/^\[orig-video-audio(?::mix:([^\]]+))?\](?:\s*([\s\S]*))?$/);
  if (!match) {
    return { isPreservedOriginal: false, isMixedWithSpeech: false, sourceSpeechTakeId: null, sourceVoiceId: null, capturedDialogue: "" };
  }
  const sourceSpeechTakeId = match[1]?.trim() || null;
  const parsedSuffix = parseSpeechSnapshot(match[2] ?? "");
  return {
    isPreservedOriginal: true,
    isMixedWithSpeech: Boolean(sourceSpeechTakeId),
    sourceSpeechTakeId,
    sourceVoiceId: parsedSuffix.voiceId,
    capturedDialogue: parsedSuffix.text,
  };
}

export function isAmbientOnlyPreservedAudioTake(take: Pick<Take, "promptSnapshot"> | null | undefined): boolean {
  if (!take) return false;
  const parsed = parsePreservedOriginalAudioSnapshot(take.promptSnapshot);
  return parsed.isPreservedOriginal && !parsed.capturedDialogue;
}

const SPEECH_V2 = "[speech-v2]";

export function buildSpeechSnapshot(text: string, voiceId: string, speechStyle?: string): string {
  if (speechStyle?.trim()) {
    return SPEECH_V2 + JSON.stringify({ voiceId: voiceId.trim() || "alloy", text: text.trim(), speechStyle: speechStyle.trim() });
  }
  return `[voice:${voiceId.trim() || "alloy"}] ${text.trim()}`;
}

export function parseSpeechSnapshot(raw: string | null | undefined): { voiceId: string | null; text: string; speechStyle?: string } {
  const trimmed = (raw ?? "").trim();
  if (trimmed.startsWith(SPEECH_V2)) {
    try {
      const snap = JSON.parse(trimmed.slice(SPEECH_V2.length));
      if (typeof snap?.text === "string" && typeof snap.voiceId === "string" && typeof snap.speechStyle === "string") {
        return { text: snap.text, voiceId: snap.voiceId, speechStyle: snap.speechStyle };
      }
    } catch { /* fall through to the legacy format */ }
  }
  const match = trimmed.match(/^\[voice:([^\]]+)\]\s*([\s\S]*)$/);
  return match ? { voiceId: match[1]!.trim(), text: match[2]!.trim() } : { voiceId: null, text: trimmed };
}

export type ShotSpeechFreshness = { state: "none" | "missing" | "stale" | "ready"; label: string; styleChanged?: boolean };

/** Resolves whether `shot.preservedNativeAudio` should actively sound alongside/without standalone speech. */
export function resolveActivePreservedNativeAudio(shot: Shot, hasActiveSpeechTake: boolean): PreservedNativeAudio | null {
  if (shot.nativeAudioEnabled !== false || !shot.preservedNativeAudio) return null;
  const pna = shot.preservedNativeAudio;
  if (!pna.capturedDialogue.trim()) return pna;
  if (hasActiveSpeechTake) return null;
  return shot.dialogue.trim() === pna.capturedDialogue.trim() ? pna : null;
}

/** Slices `PreservedNativeAudio` onto a sub-window `[windowStartTimelineSec, windowStartTimelineSec + windowDurSec]`. */
export function slicePreservedNativeAudioForWindow(
  pna: PreservedNativeAudio,
  windowStartTimelineSec: number,
  windowDurSec: number,
): PreservedNativeAudio | null {
  const rate = Math.max(0.5, Math.min(2, pna.playbackRate || 1));
  const sourceSpan = Math.max(0, pna.trimOutSec - pna.trimInSec);
  const pnaStart = Math.max(0, pna.offsetSec);
  const pnaEnd = pnaStart + sourceSpan / rate;
  const overlapStart = Math.max(windowStartTimelineSec, pnaStart);
  const overlapEnd = Math.min(windowStartTimelineSec + Math.max(0, windowDurSec), pnaEnd);
  if (overlapEnd - overlapStart <= 0.02) return null;
  const trimInSec = Number((pna.trimInSec + (overlapStart - pnaStart) * rate).toFixed(3));
  const trimOutSec = Number(Math.min(pna.trimOutSec, pna.trimInSec + (overlapEnd - pnaStart) * rate).toFixed(3));
  if (trimOutSec <= trimInSec + 0.01) return null;
  return { ...pna, trimInSec, trimOutSec, offsetSec: Number(Math.max(0, overlapStart - windowStartTimelineSec).toFixed(3)) };
}

/** Pure local (0-token) speech freshness detector; ambient-only preserved audio never masks newly added dialogue. */
export function evaluateShotSpeechStatus(shot: Shot, takes: Take[], assets: Asset[]): ShotSpeechFreshness {
  const curText = shot.dialogue.trim();
  const speechTake = resolveSelectedSpeechTake(shot, takes);
  const pna = shot.nativeAudioEnabled === false ? (shot.preservedNativeAudio ?? null) : null;
  const preservedOrig = parsePreservedOriginalAudioSnapshot(speechTake?.promptSnapshot);
  if (speechTake && preservedOrig.isPreservedOriginal) {
    if (!preservedOrig.capturedDialogue) return curText ? { state: "missing", label: "缺配音" } : { state: "none", label: "已保留环境声" };
    if (!curText) return { state: "none", label: "无台词" };
    if (preservedOrig.capturedDialogue !== curText) return { state: "stale", label: "台词已改·待重配" };
    if (preservedOrig.sourceVoiceId && preservedOrig.sourceVoiceId !== resolveShotSpeechVoiceId(shot, assets)) {
      return { state: "stale", label: "声线已改·待重配" };
    }
    return { state: "ready", label: "已保留原声" };
  }
  if (!curText) {
    return pna && !pna.capturedDialogue.trim() ? { state: "none", label: "已保留环境声" } : { state: "none", label: "无台词" };
  }
  if (speechTake) {
    const snap = parseSpeechSnapshot(speechTake.promptSnapshot);
    if (!snap.text) return { state: "ready", label: "已配音" };
    if (snap.text !== curText) return { state: "stale", label: "台词已改·待重配" };
    if (snap.voiceId && snap.voiceId !== resolveShotSpeechVoiceId(shot, assets)) return { state: "stale", label: "声线已改·待重配" };
    // New direction is a suggestion for the next take, not permission to mute or regenerate the approved one.
    if ((snap.speechStyle ?? "") !== (shot.speechStyle?.trim() ?? "")) {
      return { state: "ready", label: "读法已改，仍使用原配音", styleChanged: true };
    }
    return { state: "ready", label: "已配音" };
  }
  if (pna) {
    if (!pna.capturedDialogue.trim()) return { state: "missing", label: "缺配音" };
    return pna.capturedDialogue.trim() === curText ? { state: "ready", label: "已保留原声" } : { state: "stale", label: "台词已改·待重配" };
  }
  return { state: "missing", label: "缺配音" };
}

export type EffectiveSpeechResolution = {
  take: Take | null;
  rawSelectedTake: Take | null;
  status: ShotSpeechFreshness;
  hasPreservedSilentSpeech: boolean;
};

/** Single source of truth for speech playback, readiness, content QC, and MP4 export. */
export function resolveEffectiveSpeechTake(shot: Shot, takes: Take[], assets: Asset[]): EffectiveSpeechResolution {
  const rawSelectedTake = resolveSelectedSpeechTake(shot, takes);
  const status = evaluateShotSpeechStatus(shot, takes, assets);
  if (status.state === "none") {
    const keepAmbient = Boolean(rawSelectedTake && isAmbientOnlyPreservedAudioTake(rawSelectedTake));
    return {
      take: keepAmbient ? rawSelectedTake : null,
      rawSelectedTake,
      status,
      hasPreservedSilentSpeech: Boolean(rawSelectedTake && !keepAmbient),
    };
  }
  if (status.state === "ready" && rawSelectedTake) {
    return { take: rawSelectedTake, rawSelectedTake, status, hasPreservedSilentSpeech: false };
  }
  return { take: null, rawSelectedTake, status, hasPreservedSilentSpeech: false };
}

export type EpisodeFormalBlockingIssue = { shotId: string; shotIndex: number; shotTitle: string; reason: string; suggestion: string };

export type EpisodeExportReadiness = {
  totalShots: number;
  totalDurationSec: number;
  visualReadyCount: number;
  realVideoCount: number;
  realImageCount: number;
  placeholderCount: number;
  speechCount: number;
  subtitleCount: number;
  subtitleMode: "episode_srt" | "per_shot";
  bgmAsset: Asset | null;
  missingVisualShots: Array<{ id: string; title: string }>;
  formalBlockingIssues: EpisodeFormalBlockingIssue[];
  canExport: boolean;
  canFormalExport: boolean;
  blockingReason: string | null;
};

export function hasUnresolvedSeamIssue(prev: Shot | undefined, next: Shot): boolean {
  const review = next.performanceSheet?.seamVisualReview;
  return Boolean(prev && review?.status === "issue" && review.prevShotId === prev.id);
}

/**
 * Computes episode nominal duration subtracting dissolve transition overlaps to match
 * the export timeline planner before async speech-extension probing completes.
 */
export function estimateEpisodeNominalDurationSec(shots: ReadonlyArray<Shot>): number {
  const durs = shots.map((s) => resolveShotTrimWindow(s).effectiveDurationSec);
  let total = durs.reduce((acc, d) => acc + d, 0);
  for (let i = 0; i < shots.length - 1; i += 1) {
    const sh = shots[i]!;
    if (sh.seamTransitionType !== "dissolve") continue;
    const rawSec = Math.max(0.3, Math.min(1.2, sh.seamTransitionSec ?? 0.4));
    const maxSafe = Math.max(0.3, Math.min(Math.max(0.5, durs[i]!) - 0.1, Math.max(0.5, durs[i + 1]!) - 0.1));
    total -= Number(Math.min(rawSec, maxSafe).toFixed(2));
  }
  return Number(Math.max(0, total).toFixed(2));
}

export function evaluateEpisodeExportReadiness(workspace: ProjectWorkspace, episodeId: string | null): EpisodeExportReadiness {
  const targetEpId = episodeId ?? workspace.episodes[0]?.id ?? null;
  const epShots = targetEpId ? workspace.shots.filter((s) => s.episodeId === targetEpId).sort((a, b) => a.orderIndex - b.orderIndex) : [];

  let visualReadyCount = 0, realVideoCount = 0, realImageCount = 0, placeholderCount = 0, speechCount = 0, perShotSubtitleCount = 0;
  const missingVisualShots: Array<{ id: string; title: string }> = [];
  const formalBlockingIssues: EpisodeFormalBlockingIssue[] = [];
  const targetEpisode = targetEpId ? workspace.episodes.find((e) => e.id === targetEpId) : undefined;
  const scriptSync = targetEpId ? evaluateEpisodeScriptSyncStatus(workspace, targetEpId) : null;
  if (scriptSync?.isStale && epShots.length > 0) {
    formalBlockingIssues.push({
      shotId: SCRIPT_STALE_ISSUE_SHOT_ID, shotIndex: 0, shotTitle: "剧本改稿同步",
      reason: "剧本正文已改稿，旧分镜与旧签核已失效",
      suggestion: "请回「剧本」页重新拆镜并采纳新提案后再正式出片（仍可先导出试片）",
    });
  }
  if (isEpisodeSubtitleTrackStale(workspace, targetEpisode)) {
    formalBlockingIssues.push({
      shotId: "__episode_srt_stale__", shotIndex: 0, shotTitle: "整集 SRT 字幕轨",
      reason: "剪辑时间轴已改变，旧整集字幕已暂停使用；试片预览按镜字幕",
      suggestion: "请重新导入匹配当前成片的 SRT，或核对后选择按整集时钟使用原字幕。",
    });
  }
  const validEpisodeSrtCues = (targetEpId ? effectiveEpisodeSubtitleCues(workspace, targetEpId) : []).filter((c) => c.text.trim().length > 0 && c.endSec > c.startSec + 0.02);
  const hasEpisodeSrt = validEpisodeSrtCues.length > 0;

  for (let i = 0; i < epShots.length; i += 1) {
    const shot = epShots[i]!;
    const shotIndex = i + 1;
    if (hasUnresolvedSeamIssue(epShots[i - 1], shot)) {
      formalBlockingIssues.push({
        shotId: shot.id, shotIndex, shotTitle: shot.title,
        reason: "前一镜接缝已标为「画面穿帮待修」",
        suggestion: "回剪辑页修好该处接缝并用「看接缝」复核后再正式出片（仍可先导出试片）",
      });
    }
    const confirmedVisual = resolveActiveVisualTake(shot, workspace.takes);
    const previewVisual = resolvePreviewVisualTake(shot, workspace.takes);
    const effectiveSpeech = resolveEffectiveSpeechTake(shot, workspace.takes, workspace.assets);

    if (previewVisual) {
      visualReadyCount += 1;
      if (isVideoMediaPath(previewVisual.mediaPath)) realVideoCount += 1;
      else if (isSvgPlaceholderPath(previewVisual.mediaPath)) placeholderCount += 1;
      else realImageCount += 1;
    } else {
      missingVisualShots.push({ id: shot.id, title: shot.title });
    }

    if (!confirmedVisual) {
      formalBlockingIssues.push({
        shotId: shot.id, shotIndex, shotTitle: shot.title,
        reason: previewVisual ? "尚未选定正式画面版本" : "缺少可用画面",
        suggestion: previewVisual ? "前往分镜页点击采用确认画面版本（可先导出试片）" : "前往分镜页生成或导入画面",
      });
    } else if (isSvgPlaceholderPath(confirmedVisual.mediaPath)) {
      formalBlockingIssues.push({
        shotId: shot.id, shotIndex, shotTitle: shot.title,
        reason: "仍为占位画板", suggestion: "前往分镜页生成或导入真实画面",
      });
    }

    if (effectiveSpeech.status.state === "ready") speechCount += 1;
    if (shot.dialogue.trim()) {
      if (shot.speakerStatus !== "confirmed") {
        formalBlockingIssues.push({ shotId: shot.id, shotIndex, shotTitle: shot.title, reason: "说话人待确认", suggestion: "前往分镜页确认说话人角色" });
      }
      if (effectiveSpeech.status.state === "missing") {
        formalBlockingIssues.push({ shotId: shot.id, shotIndex, shotTitle: shot.title, reason: "有对白未配音", suggestion: "前往分镜页生成或导入对白配音" });
      } else if (effectiveSpeech.status.state === "stale") {
        formalBlockingIssues.push({ shotId: shot.id, shotIndex, shotTitle: shot.title, reason: effectiveSpeech.status.label, suggestion: "前往分镜页按当前对白重新配音（旧版本保留在候选列表供找回）" });
      }
    }
    if (shot.subtitle.trim()) perShotSubtitleCount += 1;
    if (!hasEpisodeSrt && shot.subtitleAlignmentStatus === "needs_review" && (shot.subtitle.trim() || shot.dialogue.trim())) {
      formalBlockingIssues.push({
        shotId: shot.id, shotIndex, shotTitle: shot.title,
        reason: "拆镜字幕待核对", suggestion: "该镜由无时间戳拆镜按字数估算切分，请核对修改字幕或确认对齐后再正式出片",
      });
    }
  }

  const subtitleMode: "episode_srt" | "per_shot" = hasEpisodeSrt ? "episode_srt" : "per_shot";
  const subtitleCount = hasEpisodeSrt ? validEpisodeSrtCues.length : perShotSubtitleCount;
  const bgmAsset = workspace.project.bgmAssetId ? (workspace.assets.find((a) => a.id === workspace.project.bgmAssetId) ?? null) : null;
  const totalDurationSec = estimateEpisodeNominalDurationSec(epShots);
  let blockingReason: string | null = null;
  if (epShots.length === 0) {
    blockingReason = "当前分集还没有镜头，请先在「分镜」页新增至少 1 个镜头。";
  } else if (missingVisualShots.length > 0) {
    blockingReason = `有 ${missingVisualShots.length} 个镜头（如「${missingVisualShots[0]!.title}」）缺少可用画面，当前版本试片与正片均需先补齐或导入画面后再导出。`;
  }

  return {
    totalShots: epShots.length, totalDurationSec, visualReadyCount, realVideoCount, realImageCount,
    placeholderCount, speechCount, subtitleCount, subtitleMode, bgmAsset, missingVisualShots, formalBlockingIssues,
    canExport: blockingReason === null, canFormalExport: blockingReason === null && formalBlockingIssues.length === 0, blockingReason,
  };
}
