import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildPreservedOriginalAudioSnapshot,
  isVideoMediaPath,
  parsePreservedOriginalAudioSnapshot,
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

const AUDIO_EXTS = new Set([".m4a", ".aac", ".wav", ".mp3"]);

export type PreserveOriginalAudioOutcome = {
  preserved: boolean;
  mode: "kept_speech_take" | "extracted_from_video" | "muted_without_source";
  speechTakeId: string | null;
  note: string;
};

/**
 * Restores a shot's native clip audio when the user explicitly unchecks 「只换画面，保留原声」
 * on a subsequent visual swap, detaching only auto-extracted `[orig-video-audio]` tracks
 * (leaving standalone TTS/recorded speech takes and all historical take rows intact).
 */
export function restoreShotNativeAudioOnVideoSwap(params: {
  projects: ProjectStore;
  projectId: string;
  shotId: string;
}): void {
  const ws = params.projects.openProject(params.projectId);
  const shot = ws.shots.find((s) => s.id === params.shotId);
  if (!shot) return;
  const selectedSpeech = resolveSelectedSpeechTake(shot, ws.takes);
  const detachAutoExtracted = Boolean(
    selectedSpeech && parsePreservedOriginalAudioSnapshot(selectedSpeech.promptSnapshot).isPreservedOriginal,
  );
  if (shot.nativeAudioEnabled === false || detachAutoExtracted) {
    params.projects.updateShot({
      projectId: params.projectId,
      shotId: shot.id,
      nativeAudioEnabled: true,
      ...(detachAutoExtracted ? { selectedSpeechTakeId: null } : {}),
    });
  }
}

/**
 * Implements 1-click 「只换画面，保留原声」 before switching a shot's selected video take:
 * 1. If the shot already has an active `speech` take (TTS or previously extracted original audio),
 *    leaves `selected_speech_take_id` intact and sets `native_audio_enabled = 0` so the new video's
 *    embedded audio never bleeds over the original voice.
 * 2. Otherwise, if the shot's currently adopted video take contains an embedded audio stream
 *    (e.g. Veo / Google Flow / Seedance native dialogue like "谢谢"), extracts the exact adopted
 *    `[trimInSec, trimOutSec]` audio window into a content-addressed `speech` take, selects it,
 *    and sets `native_audio_enabled = 0`.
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
  if (!shot) {
    throw new Error("找不到要保留原声的目标镜头");
  }

  if (params.enforceDurationCheck && params.incomingVideoTakeId) {
    const incoming = ws.takes.find((t) => t.id === params.incomingVideoTakeId && t.shotId === shot.id);
    if (incoming && isVideoMediaPath(incoming.mediaPath)) {
      const abs = resolveConfinedMediaPath(ws.dirPath, incoming.mediaPath);
      const dur = incoming.durationSec ?? (abs ? await probeFileDurationSec(abs, "video") : null);
      checkPreservedSeamDuration(shot, dur);
    }
  }

  const effectiveSpeech = resolveEffectiveSpeechTake(shot, ws.takes, ws.assets);
  if (effectiveSpeech.take) {
    params.projects.updateShot({
      projectId: params.projectId,
      shotId: shot.id,
      nativeAudioEnabled: false,
    });
    return {
      preserved: true,
      mode: "kept_speech_take",
      speechTakeId: effectiveSpeech.take.id,
      note: "已保留当前原声/配音并静音新画面底噪",
    };
  }

  const prevVideoTake = resolveActiveVisualTake(shot, ws.takes);
  if (
    !prevVideoTake ||
    !isVideoMediaPath(prevVideoTake.mediaPath) ||
    (params.incomingVideoTakeId && prevVideoTake.id === params.incomingVideoTakeId)
  ) {
    params.projects.updateShot({
      projectId: params.projectId,
      shotId: shot.id,
      nativeAudioEnabled: false,
    });
    return {
      preserved: false,
      mode: "muted_without_source",
      speechTakeId: null,
      note: "原镜头暂无可剥离的旧视频音轨，已静音新画面原声",
    };
  }

  const saved = await stageAdoptedNativeAudio(ws.dirPath, shot, prevVideoTake);
  if (!saved) {
    params.projects.updateShot({ projectId: params.projectId, shotId: shot.id, nativeAudioEnabled: false });
    return {
      preserved: false, mode: "muted_without_source", speechTakeId: null,
      note: "旧镜头没有启用的原声，已静音新画面原声",
    };
  }
  const { staged, durationSec: dur } = saved;
  const now = new Date().toISOString();
  const promptSnapshot = buildPreservedOriginalAudioSnapshot(shot.dialogue);
  const providerInfo = `原画面保留原声 (v${prevVideoTake.versionNumber})`;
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
        db.run(
          `UPDATE takes SET is_selected = 1, prompt_snapshot = ?, provider_info = ? WHERE id = ?`,
          promptSnapshot,
          providerInfo,
          takeId,
        );
      } else {
        takeId = `tk_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
        const maxVer =
          db.get<{ v: number | null }>(
            `SELECT MAX(version_number) AS v FROM takes WHERE shot_id = ? AND kind = 'speech'`,
            shot.id,
          )?.v ?? 0;
        db.run(`UPDATE takes SET is_selected = 0 WHERE shot_id = ? AND kind = 'speech'`, shot.id);
        db.run(
          `INSERT INTO takes (id, shot_id, kind, version_number, media_path, media_sha256, prompt_snapshot, provider_info, is_selected, duration_sec, created_at)
           VALUES (?, ?, 'speech', ?, ?, ?, ?, ?, 1, ?, ?)`,
          takeId,
          shot.id,
          Number(maxVer) + 1,
          staged.mediaPath,
          staged.mediaSha256,
          promptSnapshot,
          providerInfo,
          dur,
          now,
        );
      }
      db.run(
        `UPDATE shots
         SET selected_speech_take_id = ?,
             speech_offset_sec = 0,
             speech_trim_end_sec = NULL,
             native_audio_enabled = 0,
             updated_at = ?
         WHERE id = ?`,
        takeId,
        now,
        shot.id,
      );
      db.run(`UPDATE projects SET updated_at = ? WHERE id = ?`, now, params.projectId);
    });
  });

  return {
    preserved: true,
    mode: "extracted_from_video",
    speechTakeId: takeId,
    note: `已从旧版 v${prevVideoTake.versionNumber} 自动剥离并保留原声`,
  };
}


/** Preview and adoption share the same source window and rate; this does not modify the project DB. */
export async function stageAdoptedNativeAudio(projectDir: string, shot: Shot, take: Take) {
  if (shot.nativeAudioEnabled === false || !isVideoMediaPath(take.mediaPath)) return null;
  const source = resolveConfinedMediaPath(projectDir, take.mediaPath);
  if (!source || !existsSync(source)) throw new Error("旧镜头视频不存在，无法保留原声");
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) throw new Error("未找到可用 FFmpeg，无法保留旧镜头原声");
  const info = await probeMedia(source, ff.ffprobePath);
  if (!info.streams?.some((s) => s.codec_type === "audio")) return null;
  const win = resolveShotTrimWindow(shot);
  const rate = buildPlaybackRateAudioFilter(win.playbackRate);
  const scratch = mkdtempSync(path.join(tmpdir(), "aivora-preserve-voice-"));
  try {
    const dest = path.join(scratch, "preserved_voice.m4a");
    await runMediaBinary(ff.ffmpegPath, [
      ...BASE_FFMPEG, "-ss", String(win.trimInSec), "-t", String(win.sourceDurationSec), "-i", source,
      "-vn", "-map", "0:a:0", ...(rate ? ["-af", rate] : []), ...AUDIO_ENC, dest,
    ]);
    const durationSec = await probeFileDurationSec(dest, "speech");
    const staged = stageContentAddressedAsset({ projectDir, sourceFilePath: dest, allowedExts: AUDIO_EXTS, prefix: "orig_voice_" });
    return { staged, durationSec };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function checkPreservedSeamDuration(shot: Shot, durationSec: number | null): void {
  if (durationSec === null || durationSec + 0.05 < resolveShotTrimWindow(shot).trimOutSec) {
    throw new Error("候选画面不够长，无法按原剪点保留完整原声。请换一条足够长的候选，或取消「只换画面，保留原声」。");
  }
}
