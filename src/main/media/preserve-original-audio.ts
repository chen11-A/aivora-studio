import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildPreservedOriginalAudioSnapshot,
  isVideoMediaPath,
  resolveActiveVisualTake,
  resolveEffectiveSpeechTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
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
}): Promise<PreserveOriginalAudioOutcome> {
  const ws = params.projects.openProject(params.projectId);
  const shot = ws.shots.find((s) => s.id === params.shotId);
  if (!shot) {
    throw new Error("找不到要保留原声的目标镜头");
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

  const prevAbs = resolveConfinedMediaPath(ws.dirPath, prevVideoTake.mediaPath);
  if (!prevAbs || !existsSync(prevAbs)) {
    params.projects.updateShot({
      projectId: params.projectId,
      shotId: shot.id,
      nativeAudioEnabled: false,
    });
    return {
      preserved: false,
      mode: "muted_without_source",
      speechTakeId: null,
      note: "原视频文件缺失，已静音新画面原声",
    };
  }

  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
    throw new Error("未找到可用 FFmpeg，无法剥离并保留旧版画面原声");
  }

  const info = await probeMedia(prevAbs, ff.ffprobePath);
  const hasAudio = Boolean(info.streams?.some((s) => s.codec_type === "audio"));
  if (!hasAudio) {
    params.projects.updateShot({
      projectId: params.projectId,
      shotId: shot.id,
      nativeAudioEnabled: false,
    });
    return {
      preserved: false,
      mode: "muted_without_source",
      speechTakeId: null,
      note: "旧版视频为无声画面，已静音新画面原声",
    };
  }

  const prevWin = resolveShotTrimWindow(shot);
  const rateAudioFilter = buildPlaybackRateAudioFilter(prevWin.playbackRate);
  const scratchDir = mkdtempSync(path.join(tmpdir(), "aivora-preserve-voice-"));
  const extractedTmp = path.join(scratchDir, "preserved_voice.m4a");

  try {
    const args: string[] = [...BASE_FFMPEG];
    if (prevWin.trimInSec > 0.01) {
      args.push("-ss", String(prevWin.trimInSec));
    }
    if (prevWin.sourceDurationSec > 0.05) {
      args.push("-t", String(prevWin.sourceDurationSec));
    }
    args.push("-i", prevAbs, "-vn", "-map", "0:a:0");
    if (rateAudioFilter) {
      args.push("-af", rateAudioFilter);
    }
    args.push(...AUDIO_ENC, extractedTmp);
    await runMediaBinary(ff.ffmpegPath, args);

    const dur = await probeFileDurationSec(extractedTmp, "speech");
    const staged = stageContentAddressedAsset({
      projectDir: ws.dirPath,
      sourceFilePath: extractedTmp,
      allowedExts: AUDIO_EXTS,
      prefix: "orig_voice_",
    });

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
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
}
