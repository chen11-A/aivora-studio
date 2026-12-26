import { existsSync } from "node:fs";
import {
  isVideoMediaPath,
  parsePreservedOriginalAudioSnapshot,
  resolveActiveVisualTake,
  resolveEffectiveSpeechTake,
  resolveSelectedSpeechTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import type { PreservedNativeAudio, Shot, Take } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { ProjectStore } from "../storage/project-store";
import { probeMedia } from "./export-segment";
import { probeFfmpegStatus } from "./ffmpeg-locator";
import { resolveConfinedMediaPath } from "./media-protocol";
import { probeFileDurationSec } from "./motion-filters";

export type PreserveOriginalAudioOutcome = {
  preserved: boolean;
  mode: "kept_preserved_audio" | "kept_speech_take" | "extracted_from_video" | "muted_without_source";
  speechTakeId: string | null;
  preservedNativeAudio: PreservedNativeAudio | null;
  note: string;
};

/** Restores native audio (and any legacy `[orig-video-audio]` link) when unchecking 「只换画面，保留原声」. */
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
  if (shot.nativeAudioEnabled === false || shot.preservedNativeAudio || parsed.isPreservedOriginal) {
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
      preservedNativeAudio: null,
      ...(parsed.isPreservedOriginal ? { selectedSpeechTakeId: restoredSpeechId } : {}),
    });
  }
}

/**
 * Builds an independent `PreservedNativeAudio` descriptor pointing directly to the immutable CAS
 * source video's `[trimInSec, trimOutSec]` audio track (zero AAC re-encode priming drift).
 * Strictly returns `null` if native audio was already disabled on `shot`.
 */
export async function buildPreservedNativeAudioFromTake(params: {
  projectDir: string;
  shot: Shot;
  take: Take;
  hasActiveSpeechTake: boolean;
}): Promise<PreservedNativeAudio | null> {
  const { projectDir, shot, take, hasActiveSpeechTake } = params;
  if (shot.nativeAudioEnabled === false || !isVideoMediaPath(take.mediaPath)) return null;
  // A muted native source is not an ambience stem. Reusing it would restore a second voice.
  if (hasActiveSpeechTake && shot.audioMode !== "native_dialogue" &&
      (shot.audioMode !== "ambient_plus_vo" || /^(STS 换声|Lip-Sync):/.test(take.promptSnapshot))) return null;
  const source = resolveConfinedMediaPath(projectDir, take.mediaPath);
  if (!source || !existsSync(source)) throw new Error("旧镜头视频不存在，无法保留原声");
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffprobePath) throw new Error("未找到可用 FFprobe，无法保留旧镜头原声");
  const info = await probeMedia(source, ff.ffprobePath);
  if (!info.streams?.some((s) => s.codec_type === "audio")) return null;

  const win = resolveShotTrimWindow(shot);
  const mediaSha256 = take.mediaSha256?.trim() || sha256FileSyncChunked(source);
  // Some selection paths supply a valid dub even while the author is monitoring native dialogue.
  const capturedDialogue = shot.audioMode === "native_dialogue" || !hasActiveSpeechTake ? shot.dialogue.trim() : "";

  return {
    mediaPath: take.mediaPath,
    mediaSha256,
    sourceTakeId: take.id,
    sourceVersionNumber: take.versionNumber,
    trimInSec: win.trimInSec,
    trimOutSec: win.trimOutSec,
    offsetSec: 0,
    playbackRate: win.playbackRate,
    gainDb: 0,
    capturedDialogue,
  };
}

/**
 * Implements 1-click 「只换画面，保留原声」 before switching a shot's selected video take:
 * - Preserves the previous video's adopted audio layer into `shot.preservedNativeAudio` without
 *   touching or baking `selectedSpeechTakeId` / `speechOffsetSec` / `speechTrimEndSec`.
 * - Never re-enables native audio if it was already muted (`nativeAudioEnabled === false`).
 */
export async function preserveShotOriginalAudioBeforeVideoSwap(params: {
  projects: ProjectStore;
  projectId: string;
  shotId: string;
  incomingVideoTakeId?: string | null;
  enforceDurationCheck?: boolean;
  /** Defer the DB write until the caller can atomically swap audio and video. */
  prepareOnly?: boolean;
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

  const activeSpeech = shot.audioMode === "native_dialogue" ? null : resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;

  if (shot.nativeAudioEnabled === false) {
    if (shot.preservedNativeAudio) {
      return {
        preserved: true,
        mode: "kept_preserved_audio",
        speechTakeId: activeSpeech?.id ?? null,
        preservedNativeAudio: shot.preservedNativeAudio,
        note: "已沿用保留的旧原声/环境声并静音新画面",
      };
    }
    if (activeSpeech) {
      return {
        preserved: true,
        mode: "kept_speech_take",
        speechTakeId: activeSpeech.id,
        preservedNativeAudio: null,
        note: "已保留当前独立配音并维持原声静音",
      };
    }
    return {
      preserved: false,
      mode: "muted_without_source",
      speechTakeId: null,
      preservedNativeAudio: null,
      note: "旧镜头原声已静音，已维持静音",
    };
  }

  const prevVideoTake = resolveActiveVisualTake(shot, ws.takes);
  const canExtractFromPrev = Boolean(
    prevVideoTake &&
      isVideoMediaPath(prevVideoTake.mediaPath) &&
      !(params.incomingVideoTakeId && prevVideoTake.id === params.incomingVideoTakeId),
  );
  const pna = canExtractFromPrev
    ? await buildPreservedNativeAudioFromTake({
        projectDir: ws.dirPath,
        shot,
        take: prevVideoTake!,
        hasActiveSpeechTake: Boolean(activeSpeech),
      })
    : null;

  if (!params.prepareOnly) params.projects.updateShot({
    projectId: params.projectId,
    shotId: shot.id,
    nativeAudioEnabled: false,
    preservedNativeAudio: pna,
  });

  if (pna) {
    return {
      preserved: true,
      mode: "extracted_from_video",
      speechTakeId: activeSpeech?.id ?? null,
      preservedNativeAudio: pna,
      note: activeSpeech
        ? `已保留旧版 v${prevVideoTake!.versionNumber} 环境声（与独立配音分层混音）并静音新画面`
        : `已从旧版 v${prevVideoTake!.versionNumber} 自动剥离并保留原声`,
    };
  }
  if (activeSpeech) {
    return {
      preserved: true,
      mode: "kept_speech_take",
      speechTakeId: activeSpeech.id,
      preservedNativeAudio: null,
      note: "已保留独立配音并静音新画面",
    };
  }
  return {
    preserved: false,
    mode: "muted_without_source",
    speechTakeId: null,
    preservedNativeAudio: null,
    note: "原镜头暂无可保留的旧视频音轨，已静音新画面原声",
  };
}

export function checkPreservedSeamDuration(shot: Shot, durationSec: number | null): void {
  if (durationSec === null || durationSec + 0.05 < resolveShotTrimWindow(shot).trimOutSec) {
    throw new Error("候选画面不够长，无法覆盖当前源出点。请明确调整剪点或补拍，并核对原声覆盖。");
  }
}
