import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildPreservedOriginalAudioSnapshot,
  isVideoMediaPath,
  parsePreservedOriginalAudioSnapshot,
  parseSpeechSnapshot,
  resolveActiveVisualTake,
  resolveEffectiveSpeechTake,
  resolveSelectedSpeechTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import type { Shot, Take } from "../../shared/types/domain";
import { stageContentAddressedAsset } from "../storage/cas-file";
import type { ProjectStore } from "../storage/project-store";
import { buildPlaybackRateAudioFilter } from "./cinematic-fx";
import { probeMedia } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { AUDIO_ENC, BASE_FFMPEG } from "./ffmpeg-presets";
import { resolveConfinedMediaPath } from "./media-protocol";
import { probeFileDurationSec } from "./motion-filters";
import { resolveEffectiveAudioDurationSec } from "./stream-duration";

const AUDIO_EXTS = new Set([".m4a", ".aac", ".wav", ".mp3"]);

export type PreserveOriginalAudioOutcome = {
  preserved: boolean;
  mode: "kept_speech_take" | "extracted_from_video" | "muted_without_source";
  speechTakeId: string | null;
  note: string;
};

/** Restores native audio (and any underlying standalone speech take) when unchecking 「只换画面，保留原声」. */
export function restoreShotNativeAudioOnVideoSwap(params: {
  projects: ProjectStore;
  projectId: string;
  shotId: string;
}): void {
  const ws = params.projects.openProject(params.projectId);
  const shot = ws.shots.find((s) => s.id === params.shotId);
  if (!shot) return;
  const selectedSpeech = resolveSelectedSpeechTake(shot, ws.takes);
  const parsed = parsePreservedOriginalAudioSnapshot(selectedSpeech?.promptSnapshot);
  if (shot.nativeAudioEnabled === false || parsed.isPreservedOriginal) {
    const restoredSpeechId =
      parsed.isPreservedOriginal &&
      parsed.sourceSpeechTakeId &&
      ws.takes.some((t) => t.id === parsed.sourceSpeechTakeId && t.shotId === shot.id && t.kind === "speech")
        ? parsed.sourceSpeechTakeId
        : null;
    params.projects.updateShot({
      projectId: params.projectId,
      shotId: shot.id,
      nativeAudioEnabled: true,
      ...(parsed.isPreservedOriginal ? { selectedSpeechTakeId: restoredSpeechId } : {}),
    });
  }
}

/**
 * Implements 1-click 「只换画面，保留原声」 before switching a shot's selected video take:
 * - If the previous video has enabled native audio AND an active speech take exists (`env_plus_tts`),
 *   bounces both (`[0:a:0] -10dB` + `[1:a:0] 1.0`) into one composite `speech` take and mutes the new video.
 * - If only the previous video has native audio, extracts its adopted `[trimInSec, trimOutSec]` audio track.
 * - Otherwise keeps the existing active speech take (or mutes silently if neither source exists).
 */
export async function preserveShotOriginalAudioBeforeVideoSwap(params: {
  projects: ProjectStore;
  projectId: string;
  shotId: string;
  incomingVideoTakeId?: string | null;
  enforceDurationCheck?: boolean;
}): Promise<PreserveOriginalAudioOutcome> {
  const ws = params.projects.openProject(params.projectId);
  const shot = ws.shots.find((s) => s.id === params.shotId);
  if (!shot) throw new Error("找不到要保留原声的目标镜头");

  if (params.enforceDurationCheck && params.incomingVideoTakeId) {
    const incoming = ws.takes.find((t) => t.id === params.incomingVideoTakeId && t.shotId === shot.id);
    if (incoming && isVideoMediaPath(incoming.mediaPath)) {
      const abs = resolveConfinedMediaPath(ws.dirPath, incoming.mediaPath);
      const dur = incoming.durationSec ?? (abs ? await probeFileDurationSec(abs, "video") : null);
      checkPreservedSeamDuration(shot, dur);
    }
  }

  const effectiveSpeech = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets);
  const prevVideoTake = resolveActiveVisualTake(shot, ws.takes);
  const canExtractFromPrev = Boolean(
    prevVideoTake &&
      isVideoMediaPath(prevVideoTake.mediaPath) &&
      !(params.incomingVideoTakeId && prevVideoTake.id === params.incomingVideoTakeId) &&
      shot.nativeAudioEnabled !== false,
  );
  const saved = canExtractFromPrev
    ? await stageAdoptedNativeAudio(ws.dirPath, shot, prevVideoTake!, effectiveSpeech.take)
    : null;

  if (!saved) {
    params.projects.updateShot({ projectId: params.projectId, shotId: shot.id, nativeAudioEnabled: false });
    if (effectiveSpeech.take) {
      return {
        preserved: true,
        mode: "kept_speech_take",
        speechTakeId: effectiveSpeech.take.id,
        note: "已保留当前原声/配音并静音新画面底噪",
      };
    }
    return {
      preserved: false,
      mode: "muted_without_source",
      speechTakeId: null,
      note: canExtractFromPrev ? "旧镜头没有启用的原声，已静音新画面原声" : "原镜头暂无可剥离的旧视频音轨，已静音新画面原声",
    };
  }

  const { staged, durationSec: dur, mixedWithSpeech } = saved;
  const now = new Date().toISOString();
  const promptSnapshot = buildPreservedOriginalAudioSnapshot(
    shot.dialogue,
    mixedWithSpeech && effectiveSpeech.take
      ? { sourceSpeechTakeId: effectiveSpeech.take.id, sourceVoiceId: parseSpeechSnapshot(effectiveSpeech.take.promptSnapshot).voiceId }
      : undefined,
  );
  const providerInfo = mixedWithSpeech
    ? `原画环境声+配音 (v${prevVideoTake!.versionNumber})`
    : `原画面保留原声 (v${prevVideoTake!.versionNumber})`;
  let takeId = "";

  params.projects.withProjectDb(params.projectId, (db) => {
    db.transaction(() => {
      const existing = db.get<{ id: string }>(
        `SELECT id FROM takes WHERE shot_id = ? AND kind = 'speech' AND media_sha256 = ? LIMIT 1`,
        shot.id,
        staged.mediaSha256,
      );
      if (existing) {
        takeId = existing.id;
        db.run(`UPDATE takes SET is_selected = 0 WHERE shot_id = ? AND kind = 'speech'`, shot.id);
        db.run(`UPDATE takes SET is_selected = 1, prompt_snapshot = ?, provider_info = ? WHERE id = ?`, promptSnapshot, providerInfo, takeId);
      } else {
        takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
        const maxVer =
          db.get<{ v: number | null }>(`SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind = 'speech'`, shot.id)?.v ?? 0;
        db.run(`UPDATE takes SET is_selected = 0 WHERE shot_id = ? AND kind = 'speech'`, shot.id);
        db.run(
          `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at)
           VALUES (?, ?, 'speech', ?, ?, ?, ?, ?, 1, ?, ?)`,
          takeId, shot.id, Number(maxVer) + 1, staged.mediaPath, staged.mediaSha256, promptSnapshot, providerInfo, dur, now,
        );
      }
      db.run(
        `UPDATE shots SET selected_speech_take_id = ?, speech_offset_sec = 0, speech_trim_end_sec = NULL, native_audio_enabled = 0, updated_at = ? WHERE id = ?`,
        takeId, now, shot.id,
      );
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, params.projectId);
    });
  });

  return {
    preserved: true,
    mode: "extracted_from_video",
    speechTakeId: takeId,
    note: mixedWithSpeech
      ? `已合并保留旧版 v${prevVideoTake!.versionNumber} 环境声与当前配音，并静音新画面原声`
      : `已从旧版 v${prevVideoTake!.versionNumber} 自动剥离并保留原声`,
  };
}

/** Preview and adoption share the same source window, rate, and optional `env_plus_tts` mix; does not mutate DB. */
export async function stageAdoptedNativeAudio(projectDir: string, shot: Shot, take: Take, speechTake?: Take | null) {
  if (shot.nativeAudioEnabled === false || !isVideoMediaPath(take.mediaPath)) return null;
  const source = resolveConfinedMediaPath(projectDir, take.mediaPath);
  if (!source || !existsSync(source)) throw new Error("旧镜头视频不存在，无法保留原声");
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) throw new Error("未找到可用 FFmpeg，无法保留旧镜头原声");
  const info = await probeMedia(source, ff.ffprobePath);
  if (!info.streams?.some((s) => s.codec_type === "audio")) return null;

  const speechOffsetSec = Math.max(0, Number(shot.speechOffsetSec ?? 0) || 0);
  const speechTrimEndSec =
    shot.speechTrimEndSec !== null && shot.speechTrimEndSec !== undefined && Number.isFinite(shot.speechTrimEndSec)
      ? Math.max(0, Number(shot.speechTrimEndSec))
      : null;
  let speechAbs: string | null = null;
  if (speechTake) {
    const rawSpeechAbs = resolveConfinedMediaPath(projectDir, speechTake.mediaPath);
    if (rawSpeechAbs && existsSync(rawSpeechAbs) && (speechTrimEndSec === null || speechTrimEndSec > speechOffsetSec + 0.01)) {
      try {
        const sInfo = await probeMedia(rawSpeechAbs, ff.ffprobePath);
        const sDur = resolveEffectiveAudioDurationSec(sInfo) ?? (speechTake.durationSec ?? null);
        if (sInfo.streams?.some((s) => s.codec_type === "audio") && (sDur === null || speechOffsetSec < sDur - 0.02)) {
          speechAbs = rawSpeechAbs;
        }
      } catch {
        // Ignore unusable standalone speech stream and extract video track alone
      }
    }
  }

  const win = resolveShotTrimWindow(shot);
  const rate = buildPlaybackRateAudioFilter(win.playbackRate);
  const scratch = mkdtempSync(path.join(tmpdir(), "aivora-preserve-voice-"));
  try {
    const dest = path.join(scratch, "preserved_voice.m4a");
    if (speechAbs) {
      const args = [...BASE_FFMPEG];
      if (win.trimInSec > 0.01) args.push("-ss", String(win.trimInSec));
      args.push("-t", String(win.sourceDurationSec), "-i", source);
      if (speechOffsetSec > 0.005) args.push("-ss", speechOffsetSec.toFixed(3));
      if (speechTrimEndSec !== null && speechTrimEndSec > speechOffsetSec + 0.01) {
        args.push("-t", Number((speechTrimEndSec - speechOffsetSec).toFixed(3)).toFixed(3));
      }
      args.push("-i", speechAbs);
      const tempo = `atrim=duration=${win.sourceDurationSec},asetpts=PTS-STARTPTS,${rate ? `${rate},` : ""}`;
      args.push(
        "-filter_complex",
        `[0:a:0]${tempo}volume=-10dB[env];[1:a:0]asetpts=PTS-STARTPTS,volume=1.0[vox];[env][vox]amix=inputs=2:duration=longest:dropout_transition=0.2:normalize=0[aout]`,
        "-vn", "-map", "[aout]", ...AUDIO_ENC, dest,
      );
      await runMediaBinary(ff.ffmpegPath, args);
    } else {
      await runMediaBinary(ff.ffmpegPath, [
        ...BASE_FFMPEG, "-ss", String(win.trimInSec), "-t", String(win.sourceDurationSec), "-i", source,
        "-vn", "-map", "0:a:0", ...(rate ? ["-af", rate] : []), ...AUDIO_ENC, dest,
      ]);
    }
    const durationSec = await probeFileDurationSec(dest, "speech");
    const staged = stageContentAddressedAsset({ projectDir, sourceFilePath: dest, allowedExts: AUDIO_EXTS, prefix: "orig_voice_" });
    return { staged, durationSec, mixedWithSpeech: Boolean(speechAbs) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function checkPreservedSeamDuration(shot: Shot, durationSec: number | null): void {
  if (durationSec === null || durationSec + 0.05 < resolveShotTrimWindow(shot).trimOutSec) {
    throw new Error("候选画面不够长，无法按原剪点保留完整原声。请换一条足够长的候选，或取消「只换画面，保留原声」。");
  }
}
