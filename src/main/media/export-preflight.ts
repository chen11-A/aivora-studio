import { exportVisualReviewProblem } from "./export-visual-review-gate";
import { effectiveEpisodeSubtitleCues, isEpisodeSubtitleTrackStale } from "../../shared/episode-subtitle-track";
import { checkVideoFileCoverage } from "./source-coverage";
import { existsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import path from "node:path";
import type { ExportPreflightReport } from "../../shared/ipc-contract";
import {
  isSvgPlaceholderPath,
  isRhythmPath,
  isVideoMediaPath,
  resolveActiveVisualTake,
  resolveEffectiveSpeechTake,
  resolvePreviewVisualTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { resolveConfinedMediaPath } from "./media-protocol";
import {
  resolveEffectiveAudioDurationSec,
  resolveEffectiveVideoDurationSec,
  type ProbedMediaInfo,
} from "./stream-duration";

async function probeFile(ffprobePath: string, filePath: string): Promise<ProbedMediaInfo> {
  const { stdout } = await runMediaBinary(
    ffprobePath,
    ["-v", "error", "-show_streams", "-show_format", "-of", "json", path.resolve(filePath)],
    { timeoutMs: 12_000 },
  );
  return JSON.parse(stdout) as ProbedMediaInfo;
}

/**
 * On-demand pre-export health check (run when opening ExportModal, never during typing):
 * - Verifies every shot's selected visual & effective speech asset exists and has valid media streams
 * - Flags unconfirmed candidates (allowed in preview, blocked in formal), stale TTS, and speech > shot duration
 * - Checks free disk space conservatively (fail-open if statfs is unsupported on network/virtual FS)
 */
export async function preflightEpisodeExport(input: {
  projects?: import("../storage/project-store").ProjectStore;
  workspace: ProjectWorkspace;
  projectDir: string;
  episodeId: string;
}): Promise<ExportPreflightReport> {
  const blockingIssues: string[] = [];
  const problem = input.projects
    ? input.projects.withProjectDb(input.workspace.project.id, db =>
        exportVisualReviewProblem(input.workspace, input.projectDir, input.episodeId, { db, requireExplicitTimedReviews: false }))
    : exportVisualReviewProblem(input.workspace, input.projectDir, input.episodeId, { requireExplicitTimedReviews: false });
  if (problem) blockingIssues.push(problem);
  const warnings: string[] = [];
  const shortClips: ExportPreflightReport["shortClips"] = [];

  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffprobePath) {
    blockingIssues.push(ff.message);
    return { ok: false, blockingIssues, warnings, shortClips, freeSpaceMb: null };
  }
  const ffprobePath = ff.ffprobePath;

  const shots = input.workspace.shots
    .filter((s) => s.episodeId === input.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  if (shots.length === 0) {
    blockingIssues.push("当前分集尚无镜头，请先在分镜页添加镜头。");
    return { ok: false, blockingIssues, warnings, shortClips, freeSpaceMb: null };
  }

  const hasEpisodeSrt = effectiveEpisodeSubtitleCues(input.workspace, input.episodeId).length > 0;
  if (isEpisodeSubtitleTrackStale(input.workspace, input.workspace.episodes.find((e) => e.id === input.episodeId))) {
    warnings.push("当前剪辑和整集 SRT 不匹配。试片使用按镜字幕；正式出片前请重新导入，或核对后固定整集时钟。");
  }
  let totalDurationSec = 0;
  for (const shot of shots) {
    const win = resolveShotTrimWindow(shot);
    totalDurationSec += Math.max(0.5, win.effectiveDurationSec);
    const confirmedVisual = resolveActiveVisualTake(shot, input.workspace.takes);
    const visual = confirmedVisual ?? resolvePreviewVisualTake(shot, input.workspace.takes);
    if (!visual) {
      blockingIssues.push(`镜头「${shot.title}」缺少画面版本。`);
      continue;
    }
    if (isRhythmPath(visual.mediaPath)) {
      warnings.push(`「${shot.title}」为本地节奏占位卡，可导出试片。正式交付前请导入或生成真实画面。`);
    } else if (!confirmedVisual) {
      warnings.push(
        `「${shot.title}」仅有未采用的候选画面，正式交付前须先回分镜页点击采用（当前可先导出试片）。`,
      );
    }
    const visualAbs = resolveConfinedMediaPath(input.projectDir, visual.mediaPath);
    if (!visualAbs || !existsSync(visualAbs)) {
      blockingIssues.push(`镜头「${shot.title}」的画面文件已丢失（${visual.mediaPath}）。`);
      continue;
    }

    if (isVideoMediaPath(visualAbs)) {
      try {
        const coverage = await checkVideoFileCoverage({ workspace: input.workspace, shot, file: visualAbs, ffprobePath });
        if (coverage) blockingIssues.push(`「${shot.title}」${coverage}`);
        const info = await probeFile(ffprobePath, visualAbs);
        const hasVideo = Boolean(info.streams?.some((s) => s.codec_type === "video"));
        if (!hasVideo) {
          blockingIssues.push(`镜头「${shot.title}」的视频文件缺少有效视频流，可能已损坏。`);
        } else {
          const rawVideoDur = resolveEffectiveVideoDurationSec(info);
          const audioDur = resolveEffectiveAudioDurationSec(info);
          const videoDur =
            rawVideoDur !== null ? Math.max(0, rawVideoDur - win.trimInSec) : null;
          if (videoDur !== null && videoDur + 0.15 < win.sourceDurationSec) {
            shortClips.push({
              shotId: shot.id,
              shotTitle: shot.title,
              shotDurationSec: win.sourceDurationSec,
              clipDurationSec: Number(videoDur.toFixed(2)),
            });
            const trackNote =
              audioDur !== null && rawVideoDur !== null && audioDur - rawVideoDur > 0.5
                ? `（画面轨 ${rawVideoDur.toFixed(1)}s，音轨 ${audioDur.toFixed(1)}s）`
                : `（可用画面 ${videoDur.toFixed(1)}s）`;
            warnings.push(`「${shot.title}」视频画面短于镜头采用源时长 ${win.sourceDurationSec}s${trackNote}，请先调整剪点或补拍。`);
          }
        }
      } catch {
        blockingIssues.push(`镜头「${shot.title}」的视频文件无法解码，请重新导入或切换版本。`);
      }
    } else if (!isSvgPlaceholderPath(visualAbs)) {
      try {
        const info = await probeFile(ffprobePath, visualAbs);
        if (!info.streams?.some((s) => s.codec_type === "video")) {
          blockingIssues.push(`镜头「${shot.title}」的图片素材无法识别，可能已损坏。`);
        }
      } catch {
        blockingIssues.push(`镜头「${shot.title}」的图片素材读取失败，请重新导入。`);
      }
    }

    const effectiveSpeech = resolveEffectiveSpeechTake(shot, input.workspace.takes, input.workspace.assets);
    const speech = effectiveSpeech.take;
    let speechDur: number | null = null;
    if (effectiveSpeech.status.state === "stale") {
      warnings.push(
        `「${shot.title}」${effectiveSpeech.status.label}：正式出片不可播旧对白配音，请回分镜页重新配音（旧版本仍保留在候选列表）。`,
      );
    } else if (speech) {
      const speechAbs = resolveConfinedMediaPath(input.projectDir, speech.mediaPath);
      if (!speechAbs || !existsSync(speechAbs)) {
        blockingIssues.push(`镜头「${shot.title}」的对白配音文件丢失（${speech.mediaPath}）。`);
      } else {
        try {
          const info = await probeFile(ffprobePath, speechAbs);
          if (!info.streams?.some((s) => s.codec_type === "audio")) {
            blockingIssues.push(`镜头「${shot.title}」的配音文件不含有效音频流，可能已损坏。`);
          } else {
            const rawSpeechDur = resolveEffectiveAudioDurationSec(info);
            const speechStart = Math.max(0, shot.speechOffsetSec ?? 0);
            const speechEnd =
              shot.speechTrimEndSec !== undefined &&
              shot.speechTrimEndSec !== null &&
              shot.speechTrimEndSec > speechStart
                ? rawSpeechDur !== null
                  ? Math.min(rawSpeechDur, shot.speechTrimEndSec)
                  : shot.speechTrimEndSec
                : rawSpeechDur;
            speechDur = speechEnd !== null ? Math.max(0, speechEnd - speechStart) : null;
            if (speechDur !== null && speechDur > win.effectiveDurationSec + 0.15) {
              warnings.push(
                `「${shot.title}」对白配音实测 ${speechDur.toFixed(1)}s，超出镜头时长 ${win.effectiveDurationSec}s，导出将自动延展末帧以保住末尾台词，建议回分镜页拉长时长。`,
              );
            }
          }
        } catch {
          blockingIssues.push(`镜头「${shot.title}」的配音文件无法解码，请重新导入。`);
        }
      }
    } else if (shot.dialogue.trim()) {
      const dialogueUnits = [...shot.dialogue.trim()].reduce(
        (sum, ch) => sum + ((ch.codePointAt(0) ?? 0) < 128 ? 0.5 : 1),
        0,
      );
      const estimatedSpeakSec = dialogueUnits / 4.8;
      if (estimatedSpeakSec > win.effectiveDurationSec + 0.8) {
        warnings.push(
          `「${shot.title}」对白约 ${Math.ceil(dialogueUnits)} 字（预计需 ${estimatedSpeakSec.toFixed(1)}s），可能放不下当前 ${win.effectiveDurationSec}s 镜头时长，建议适当拉长或精简台词。`,
        );
      }
    }

    const subtitleText = shot.subtitle.trim();
    if (
      !hasEpisodeSrt &&
      shot.subtitleAlignmentStatus === "needs_review" &&
      (subtitleText || shot.dialogue.trim())
    ) {
      warnings.push(
        `「${shot.title}」由无时间戳拆镜按字数估算切分，字幕尚未与配音对齐，请核对修改或确认对齐后再正式出片。`,
      );
    }
    if (subtitleText) {
      const maxLineUnits = input.workspace.project.aspectRatio === "9:16" ? 16 : 22;
      const lineUnits = subtitleText
        .split(/\r?\n/)
        .map((line) =>
          [...line].reduce((sum, ch) => sum + ((ch.codePointAt(0) ?? 0) < 128 ? 0.5 : 1), 0),
        );
      const longest = Math.max(...lineUnits);
      if (longest > maxLineUnits) {
        warnings.push(
          `「${shot.title}」字幕单行约 ${Math.ceil(longest)} 字（超过 ${maxLineUnits} 字建议上限），容易折行遮挡画面，建议手动换行或精简。`,
        );
      }
    }
  }

  // Advisory disk-space check (fail-open if statfs is unsupported on UNC/virtual mounts)
  let freeSpaceMb: number | null = null;
  try {
    const stats = await statfs(input.projectDir);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(freeBytes) && freeBytes > 0) {
      freeSpaceMb = Math.round(freeBytes / (1024 * 1024));
      const estimatedMb = Math.max(120, Math.round(totalDurationSec * 4 + 80));
      if (freeSpaceMb < estimatedMb) {
        blockingIssues.push(
          `工程所在磁盘剩余空间不足（约 ${freeSpaceMb} MB，本次导出临时文件与成片预计需约 ${estimatedMb} MB）。`,
        );
      } else if (freeSpaceMb < estimatedMb * 2) {
        warnings.push(`工程所在磁盘剩余空间偏紧（约 ${freeSpaceMb} MB），建议导出后及时清理磁盘。`);
      }
    }
  } catch {
    // Fail-open on filesystems that do not support statfs
  }

  return {
    ok: blockingIssues.length === 0,
    blockingIssues,
    warnings,
    shortClips,
    freeSpaceMb,
  };
}
