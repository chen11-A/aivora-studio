import { effectiveEpisodeSubtitleCues, isEpisodeSubtitleTrackStale } from "../../shared/episode-subtitle-track";
import { hasUnresolvedSeamIssue } from "../../shared/seam-continuity-audit";
import { retakeReleaseIssue } from "../../shared/retake-release";
import {
  isSvgPlaceholderPath,
  failedDeliveryReview,
  FAILED_DELIVERY_REVIEW,
  isRhythmPath,
  resolveActiveVisualTake,
  resolveEffectiveSpeechTake,
  resolvePreviewVisualTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import { evaluateEpisodeScriptSyncStatus, SCRIPT_STALE_ISSUE_SHOT_ID } from "../../shared/script-sync";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { wrapSubtitleText } from "./subtitles";

export type ContentQcIssueSeverity = "error" | "warn";

export type ContentQcIssue = {
  id: string;
  severity: ContentQcIssueSeverity;
  category:
    | "stale_episode_srt"
    | "stale_script_shots"
    | "placeholder_visual"
    | "missing_visual"
    | "failed_video_review"
    | "unconfirmed_speaker"
    | "stale_speech"
    | "subtitle_wrap"
    | "subtitle_speed"
    | "subtitle_overlap"
    | "unaligned_split_subtitle"
    | "classified_freeze_suspect"
    | "seam_needs_repair";
  episodeId: string;
  shotId: string;
  shotIndex: number;
  shotTitle: string;
  message: string;
  suggestion: string;
};

export type ContentQcReport = {
  episodeId: string;
  snapshotDigest: string;
  ok: boolean;
  requiresHumanSignOff: true;
  humanSignedOff: boolean;
  errorCount: number;
  warnCount: number;
  issues: ContentQcIssue[];
  highRiskSeamShotIds: string[];
  summary: string;
};

const MAX_CJK_CHARS_PER_SEC = 8.5;

/**
 * F14: Deterministic Content Review & Subtitle Technical QC bound to `snapshotDigest`.
 * - Checks script-to-storyboard sync, placeholder visuals (forbidden in formal delivery),
 *   unconfirmed/missing visuals, unconfirmed speakers, stale/mismatched TTS, subtitle line wrap/safe-area,
 *   reading speed, and flags high-risk seams for optional F16-gated ContactSheet inspection.
 * - NEVER auto-approves formal delivery (`requiresHumanSignOff: true`, `humanSignedOff` controlled by user).
 */
export function runEpisodeContentAndSubtitleQc(input: {
  workspace: ProjectWorkspace;
  episodeId: string;
  humanSignedOff?: boolean;
}): ContentQcReport {
  const { workspace, episodeId, humanSignedOff = false } = input;
  const snapshotDigest = computeEpisodeExportSnapshotDigest(workspace, episodeId);
  const epShots = workspace.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const maxLineLimit = workspace.project.aspectRatio === "9:16" ? 16 : 22;
  const issues: ContentQcIssue[] = [];
  const highRiskSeamShotIds: string[] = [];

  const episode = workspace.episodes.find((e) => e.id === episodeId);
  const episodeSrt = effectiveEpisodeSubtitleCues(workspace, episodeId);
  if (isEpisodeSubtitleTrackStale(workspace, episode)) {
    issues.push({
      id: `cqc_srt_stale_${episodeId}`, severity: "error", category: "stale_episode_srt",
      episodeId, shotId: "__episode_srt_stale__", shotIndex: 0, shotTitle: "整集 SRT 字幕轨",
      message: "剪辑时间轴已改变，旧整集 SRT 字幕不再覆盖按镜字幕。",
      suggestion: "请重新导入当前成片的 SRT，或核对后明确选择固定整集时钟。",
    });
  }
  const scriptSync = evaluateEpisodeScriptSyncStatus(workspace, episodeId);
  if (scriptSync.isStale && epShots.length > 0) {
    issues.push({
      id: `cqc_script_stale_${episodeId}`,
      severity: "error",
      category: "stale_script_shots",
      episodeId,
      shotId: SCRIPT_STALE_ISSUE_SHOT_ID,
      shotIndex: 0,
      shotTitle: "剧本改稿同步",
      message: "本集剧本正文已改稿，当前分镜仍对应旧稿（旧审片签核已失效）",
      suggestion: "请回「剧本」页重新拆镜并采纳新提案后再审片与正式交付（仍可先导出试片）",
    });
  }

  let cursorSec = 0;
  let prevSubEnd = -1;

  for (let i = 0; i < epShots.length; i += 1) {
    const shot = epShots[i]!;
    if (hasUnresolvedSeamIssue(epShots[i - 1], shot)) {
      issues.push({
        id: `cqc_seam_${shot.id}`, severity: "error", category: "seam_needs_repair",
        episodeId, shotId: shot.id, shotIndex: i + 1, shotTitle: shot.title,
        message: "前一镜接到这里仍被标记为「画面穿帮待修」",
        suggestion: "在剪辑页修好这处接缝，再用「看接缝」复核。也可先导出试片。",
      });
    }
    const win = resolveShotTrimWindow(shot);
    const startSec = cursorSec;
    const endSec = Number((cursorSec + win.effectiveDurationSec).toFixed(2));
    const visual = resolveActiveVisualTake(shot, workspace.takes);
    const release = retakeReleaseIssue(workspace.project.id, shot, workspace.takes, visual);
    const previewVisual = visual ?? resolvePreviewVisualTake(shot, workspace.takes);
    const effectiveSpeech = resolveEffectiveSpeechTake(shot, workspace.takes, workspace.assets);
    const speech = effectiveSpeech.take;

    if (!visual && !isRhythmPath(previewVisual?.mediaPath)) {
      issues.push({
        id: `cqc_miss_${shot.id}`,
        severity: "error",
        category: "missing_visual",
        episodeId,
        shotId: shot.id,
        shotIndex: i + 1,
        shotTitle: shot.title,
        message: previewVisual
          ? "尚未选定正式画面版本（仅有未采用候选，正式出片不会自动替选）"
          : "缺少可用画面版本",
        suggestion: previewVisual
          ? "前往分镜页点击采用确认画面版本，或先导出试片预演"
          : "前往分镜页生成或导入画面素材",
      });
    } else if (release) {
      issues.push({
        id: `cqc_excerpt_${shot.id}`, severity: "error", category: "failed_video_review",
        episodeId, shotId: shot.id, shotIndex: i + 1, shotTitle: shot.title,
        message: release, suggestion: "请核对另批来源并重新试排，或改选其他版本。",
      });
    } else if (failedDeliveryReview(visual)) {
      issues.push({
        id: `cqc_review_${shot.id}`, severity: "error", category: "failed_video_review",
        episodeId, shotId: shot.id, shotIndex: i + 1, shotTitle: shot.title,
        message: FAILED_DELIVERY_REVIEW, suggestion: "前往 A/B 对比篮查看未达标的节拍。",
      });
    } else if (isSvgPlaceholderPath(previewVisual?.mediaPath)) {
      issues.push({
        id: `cqc_svg_${shot.id}`,
        severity: "error",
        category: "placeholder_visual",
        episodeId,
        shotId: shot.id,
        shotIndex: i + 1,
        shotTitle: shot.title,
        message: "仍在使用占位画板，不可作为正式成片交付",
        suggestion: "生成或导入真实画面素材，或先导出快速试片",
      });
    } else if (visual?.kind === "video" && visual.durationSec && visual.durationSec + 0.5 < win.sourceDurationSec) {
      highRiskSeamShotIds.push(shot.id);
      issues.push({
        id: `cqc_freeze_${shot.id}`,
        severity: "warn",
        category: "classified_freeze_suspect",
        episodeId,
        shotId: shot.id,
        shotIndex: i + 1,
        shotTitle: shot.title,
        message: `非静帧视频素材时长（${visual.durationSec}s）短于采用源时长（${win.sourceDurationSec}s），末尾将停帧补齐`,
        suggestion: "缩短裁切区间、换更长版本，或用 ContactSheet 抽查接缝帧",
      });
    }

    if (shot.dialogue.trim() && shot.speakerStatus !== "confirmed") {
      issues.push({
        id: `cqc_spk_${shot.id}`,
        severity: "error",
        category: "unconfirmed_speaker",
        episodeId,
        shotId: shot.id,
        shotIndex: i + 1,
        shotTitle: shot.title,
        message: "有台词但说话人未确认",
        suggestion: "在分镜页右侧确认说话人角色并补齐配音",
      });
    } else if (shot.dialogue.trim() && shot.audioMode !== "native_dialogue" && effectiveSpeech.status.state === "stale") {
      issues.push({
        id: `cqc_stalespeech_${shot.id}`,
        severity: "error",
        category: "stale_speech",
        episodeId,
        shotId: shot.id,
        shotIndex: i + 1,
        shotTitle: shot.title,
        message: `${effectiveSpeech.status.label}（正式出片不可播旧对白配音）`,
        suggestion: "在分镜页按当前对白重新配音（旧配音版本仍保留在候选列表供找回）",
      });
    } else if (
      shot.dialogue.trim() &&
      effectiveSpeech.status.state !== "ready" &&
      !(shot.audioMode === "native_dialogue" && (shot.nativeAudioEnabled ?? true) && visual?.kind === "video" && visual.hasAudio !== false)
    ) {
      issues.push({
        id: `cqc_nospeech_${shot.id}`,
        severity: "warn",
        category: "unconfirmed_speaker",
        episodeId,
        shotId: shot.id,
        shotIndex: i + 1,
        shotTitle: shot.title,
        message: "缺配音（仅有台词文本，尚未采用配音版本）",
        suggestion: "在分镜页生成或导入对白配音后采用",
      });
    } else if (shot.audioMode !== "native_dialogue" && speech?.durationSec) {
      const spStart = Math.max(0, shot.speechOffsetSec ?? 0);
      const spEnd =
        shot.speechTrimEndSec !== undefined &&
        shot.speechTrimEndSec !== null &&
        shot.speechTrimEndSec > spStart
          ? Math.min(speech.durationSec, shot.speechTrimEndSec)
          : speech.durationSec;
      const slicedSpeechDur = Math.max(0, spEnd - spStart);
      if (slicedSpeechDur > win.effectiveDurationSec + 0.15) {
        issues.push({
          id: `cqc_speechdur_${shot.id}`,
          severity: "warn",
          category: "classified_freeze_suspect",
          episodeId,
          shotId: shot.id,
          shotIndex: i + 1,
          shotTitle: shot.title,
          message: `对白配音时长（${slicedSpeechDur.toFixed(1)}s）超出镜头采用时长（${win.effectiveDurationSec}s），导出将自动延展末帧以保住尾词`,
          suggestion: "建议在分镜页适当拉长该镜时长，让画面节奏与对白匹配",
        });
      }
    }

    const hasEpisodeSrt = episodeSrt.length > 0;
    const sub = hasEpisodeSrt ? "" : shot.subtitle.trim();
    if (!hasEpisodeSrt && shot.subtitleAlignmentStatus === "needs_review" && (sub || shot.dialogue.trim())) {
      issues.push({
        id: `cqc_subalign_${shot.id}`,
        severity: "error",
        category: "unaligned_split_subtitle",
        episodeId,
        shotId: shot.id,
        shotIndex: i + 1,
        shotTitle: shot.title,
        message: "拆镜字幕由无时间戳文本按字数估算切分，尚未与配音精确对齐",
        suggestion: "请在剪辑台核对修改前后两段字幕文案，或确认无误后再正式出片",
      });
    }
    if (!hasEpisodeSrt && sub) {
      if (prevSubEnd > startSec + 0.01) {
        issues.push({
          id: `cqc_subov_${shot.id}`,
          severity: "error",
          category: "subtitle_overlap",
          episodeId,
          shotId: shot.id,
          shotIndex: i + 1,
          shotTitle: shot.title,
          message: "字幕时间区间与上一镜重叠",
          suggestion: "检查镜头裁切区间",
        });
      }
      prevSubEnd = endSec;
      const wrapped = wrapSubtitleText(sub, maxLineLimit);
      if (wrapped.length > 2) {
        issues.push({
          id: `cqc_subwrap_${shot.id}`,
          severity: "warn",
          category: "subtitle_wrap",
          episodeId,
          shotId: shot.id,
          shotIndex: i + 1,
          shotTitle: shot.title,
          message: `字幕折行后共 ${wrapped.length} 行（安全区建议不超过 2 行，单行上限 ${maxLineLimit} 字）`,
          suggestion: "精简字幕文案或拆分为两个镜头",
        });
      }
      const charCount = [...sub.replace(/\s+/g, "")].length;
      const cps = charCount / Math.max(0.5, win.effectiveDurationSec);
      if (cps > MAX_CJK_CHARS_PER_SEC) {
        issues.push({
          id: `cqc_subspd_${shot.id}`,
          severity: "warn",
          category: "subtitle_speed",
          episodeId,
          shotId: shot.id,
          shotIndex: i + 1,
          shotTitle: shot.title,
          message: `字幕阅读语速偏快（约 ${cps.toFixed(1)} 字/秒，建议 <= ${MAX_CJK_CHARS_PER_SEC} 字/秒）`,
          suggestion: "拉长本镜时长或精简字幕字数",
        });
      }
    }

    cursorSec = endSec;
  }

  const epSrtCues = episodeSrt
    .filter((c) => c.text.trim().length > 0 && c.endSec > c.startSec + 0.02)
    .sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  let prevEpCueEnd = -1;
  for (let idx = 0; idx < epSrtCues.length; idx += 1) {
    const cue = epSrtCues[idx]!;
    if (prevEpCueEnd > cue.startSec + 0.02) {
      issues.push({
        id: `cqc_epsrt_ov_${idx}`,
        severity: "warn",
        category: "subtitle_overlap",
        episodeId,
        shotId: epShots[0]?.id ?? "__episode__",
        shotIndex: 0,
        shotTitle: `整集 SRT 第 ${idx + 1} 条`,
        message: `整集 SRT 字幕时间段（${cue.startSec.toFixed(1)}s~${cue.endSec.toFixed(1)}s）与上一条重叠`,
        suggestion: "建议在剪辑台微调该条字幕的起止时间，避免同屏双字幕堆叠",
      });
    }
    prevEpCueEnd = cue.endSec;
  }

  const errorCount = issues.filter((x) => x.severity === "error").length;
  const warnCount = issues.filter((x) => x.severity === "warn").length;
  const ok = errorCount === 0;
  const summary =
    errorCount > 0
      ? `内容与字幕审查未通过：${errorCount} 项阻断问题、${warnCount} 项提醒。`
      : warnCount > 0
        ? `无阻断项，有 ${warnCount} 项建议复核；${humanSignedOff ? "已人工签核" : "待人工签核"}。`
        : humanSignedOff
          ? "内容与字幕审查通过，已人工签核。"
          : "内容与字幕规则检查通过，等待人工最终签核。";

  return {
    episodeId,
    snapshotDigest,
    ok,
    requiresHumanSignOff: true,
    humanSignedOff: ok ? humanSignedOff : false,
    errorCount,
    warnCount,
    issues,
    highRiskSeamShotIds,
    summary,
  };
}
