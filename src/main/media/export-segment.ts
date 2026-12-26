import { rhythmCaption, rhythmReceipt } from "../../shared/rhythm-cards";
import { hasDynamicPostMotion } from "../../shared/motion-review";
import { readShotMotionReviewFromProjectDir } from "../storage/motion-review-store";
import { verifyMotionReviewMediaIntegrity } from "./motion-review-integrity";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  isAmbientOnlyPreservedAudioTake,
  isSvgPlaceholderPath,
  isVideoMediaPath,
  resolveActivePreservedNativeAudio,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import type { AspectRatio, ColorGradePreset, Shot, Take } from "../../shared/types/domain";
import type { HardwareEncoderId } from "../../shared/types/v24-cinematics";
import { resolveShotAudioContract, type ShotAudioContract } from "./audio-contract";
import {
  appendCinematicVideoFilters,
  buildPlaybackRateAudioFilter,
  buildPlaybackRateVideoFilter,
} from "./cinematic-fx";
import { runMediaBinary } from "./ffmpeg-locator";
import { AUDIO_ENC, BASE_FFMPEG } from "./ffmpeg-presets";
import { buildAssFilterArg, resolveBundledFontInfo } from "./font-locator";
import { runWithVideoEncoderFallback } from "./hw-encoder";
import { probeMediaCached } from "./media-probe-cache";
import { resolveConfinedMediaPath } from "./media-protocol";
import { buildRasterMotionFilter } from "./motion-filters";
import {
  buildNormalizedVideoFilter,
  computeSegmentCacheKey,
  getCachedSegmentPath,
  storeCachedSegment,
  type ReframeParams,
} from "./segment-cache";
import {
  resolveEffectiveAudioDurationSec,
  resolveEffectiveVideoDurationSec,
  type ProbedMediaInfo,
} from "./stream-duration";
import { buildAssHeader, escapeAssText, videoDimensions } from "./subtitles";

export { AUDIO_ENC, BASE_FFMPEG, VIDEO_ENC } from "./ffmpeg-presets";

export async function probeMedia(
  filePath: string,
  ffprobePath: string,
  signal?: AbortSignal,
): Promise<ProbedMediaInfo> {
  return probeMediaCached(filePath, ffprobePath, signal);
}

export function fitFilter(aspectRatio: AspectRatio): string {
  return buildNormalizedVideoFilter({ aspectRatio, fps: "30" });
}

function extractSvgCardMeta(svgPath: string, shot: Shot, take: Take): { bgHex: string; label: string } {
  let bgHex = "0x1b2029";
  try {
    const raw = readFileSync(svgPath, "utf8");
    const stops = [...raw.matchAll(/stop-color="(#[0-9a-fA-F]{6})"/g)].map((m) => m[1]!);
    const chosen = stops[1] ?? stops[0];
    if (chosen) bgHex = `0x${chosen.slice(1)}`;
  } catch {
    // Keep neutral studio dark card color
  }
  const label = `${shot.title}（版本 ${take.versionNumber}）`;
  return { bgHex, label };
}

/**
 * Computes both:
 * - `renderDurationSec`: never truncates an effective TTS speech take (e.g., 6s speech in 4s shot -> 6.12s).
 * - `spokenDurationSec`: the exact spoken window for freeze-QC relaxation (real probed speech duration,
 *   or a conservative speaking-rate estimate when dialogue has no TTS yet — NEVER blindly relaxing an entire 8s shot!).
 */
export async function resolveSpeechPreservingDurationSec(params: {
  nominalDurationSec: number;
  speechTake: Take | null;
  speechOffsetSec?: number;
  speechTrimEndSec?: number | null;
  dialogueText?: string;
  projectDir: string;
  ffprobePath: string;
  signal?: AbortSignal;
}): Promise<{ renderDurationSec: number; spokenDurationSec: number | null }> {
  const {
    nominalDurationSec,
    speechTake,
    speechOffsetSec = 0,
    speechTrimEndSec = null,
    dialogueText,
    projectDir,
    ffprobePath,
    signal,
  } = params;
  if (speechTake && !isAmbientOnlyPreservedAudioTake(speechTake)) {
    let rawSpeechDur =
      speechTake.durationSec && Number.isFinite(speechTake.durationSec) ? speechTake.durationSec : null;
    const speechAbs = resolveConfinedMediaPath(projectDir, speechTake.mediaPath);
    if (speechAbs && existsSync(speechAbs)) {
      try {
        const info = await probeMedia(speechAbs, ffprobePath, signal);
        const probed = resolveEffectiveAudioDurationSec(info);
        if (probed !== null && probed > 0) rawSpeechDur = probed;
      } catch {
        // Keep metadata duration fallback if probe fails
      }
    }
    const offset = Math.max(0, Number.isFinite(speechOffsetSec) ? speechOffsetSec : 0);
    const hasExplicitEnd =
      speechTrimEndSec !== null && speechTrimEndSec !== undefined && Number.isFinite(speechTrimEndSec);
    let speechDur: number | null = rawSpeechDur;
    if (hasExplicitEnd) {
      const cappedEnd =
        rawSpeechDur !== null ? Math.min(rawSpeechDur, speechTrimEndSec) : speechTrimEndSec;
      speechDur = Number(Math.max(0, cappedEnd - offset).toFixed(3));
    } else if (rawSpeechDur !== null) {
      speechDur = Number(Math.max(0, rawSpeechDur - offset).toFixed(3));
    }
    if (speechDur !== null && speechDur <= 0.02) {
      return { renderDurationSec: nominalDurationSec, spokenDurationSec: null };
    }
    const renderDurationSec =
      speechDur !== null && speechDur > nominalDurationSec + 0.05
        ? Number((speechDur + 0.12).toFixed(2))
        : nominalDurationSec;
    const spokenDurationSec =
      speechDur !== null
        ? Number(Math.min(renderDurationSec, Math.max(0.2, speechDur)).toFixed(2))
        : nominalDurationSec;
    return { renderDurationSec, spokenDurationSec };
  }

  const trimmed = (dialogueText ?? "").trim();
  if (!trimmed) {
    return { renderDurationSec: nominalDurationSec, spokenDurationSec: null };
  }
  const units = [...trimmed].reduce((sum, ch) => sum + ((ch.codePointAt(0) ?? 0) < 128 ? 0.5 : 1), 0);
  const estSpoken = Number(Math.min(nominalDurationSec, Math.max(0.6, units / 4.2)).toFixed(2));
  return { renderDurationSec: nominalDurationSec, spokenDurationSec: estSpoken };
}

function pushSpeechInputArgs(
  inputArgs: string[],
  speechAbs: string,
  speechOffsetSec: number,
  speechTrimEndSec: number | null,
): void {
  if (speechOffsetSec > 0.005) inputArgs.push("-ss", speechOffsetSec.toFixed(3));
  if (speechTrimEndSec !== null && speechTrimEndSec > speechOffsetSec + 0.01) {
    inputArgs.push("-t", Number((speechTrimEndSec - speechOffsetSec).toFixed(3)).toFixed(3));
  }
  inputArgs.push("-i", speechAbs);
}

type ResolvedPreservedEnv = {
  absPath: string;
  trimInSec: number;
  sourceDurSec: number;
  offsetSec: number;
  playbackRate: number;
  gainDb: number;
  mediaSha256: string;
};

function buildPreservedFilterBody(env: ResolvedPreservedEnv, durNum: number, extraDb: number): string {
  const rateAf = buildPlaybackRateAudioFilter(env.playbackRate);
  const delayMs = Math.round(env.offsetSec * 1000);
  const totalDb = env.gainDb + extraDb;
  return [
    `atrim=duration=${env.sourceDurSec.toFixed(3)}`,
    "asetpts=PTS-STARTPTS",
    ...(rateAf ? [rateAf] : []),
    // adelay can emit its first silence block with no PTS. Count samples including the delay before amix.
    ...(delayMs > 0 ? ["aformat=channel_layouts=stereo", `adelay=${delayMs}|${delayMs}`, "asetpts=N/SR/TB"] : []),
    `apad=whole_dur=${durNum}`,
    ...(Math.abs(totalDb) > 0.01 ? [`volume=${totalDb.toFixed(2)}dB`] : []),
  ].join(",");
}

function appendSegmentAudioArgs(params: {
  inputArgs: string[];
  vf: string;
  dur: string;
  durNum: number;
  audioContract: ShotAudioContract;
  useClipEnv: boolean;
  clipTempoPrefix: string;
  preservedEnv: ResolvedPreservedEnv | null;
  speechAbs: string | null;
  speechOffsetSec: number;
  speechTrimEndSec: number | null;
  antiClickFade: boolean;
}): string[] {
  const {
    inputArgs, vf, dur, durNum, audioContract,
    useClipEnv, clipTempoPrefix, preservedEnv,
    speechAbs, speechOffsetSec, speechTrimEndSec, antiClickFade,
  } = params;
  const fadeOutStart = Math.max(0, Number((durNum - 0.015).toFixed(3)));
  const fadeTail = antiClickFade ? `,afade=t=in:st=0:d=0.015,afade=t=out:st=${fadeOutStart}:d=0.015` : "";
  const pushPreservedInput = () => {
    if (preservedEnv!.trimInSec > 0.005) inputArgs.push("-ss", preservedEnv!.trimInSec.toFixed(3));
    inputArgs.push("-t", preservedEnv!.sourceDurSec.toFixed(3), "-i", preservedEnv!.absPath);
  };

  if (audioContract === "env_plus_tts" && speechAbs && (preservedEnv || useClipEnv)) {
    let envChain = "";
    let voxIdx = 1;
    if (preservedEnv) {
      pushPreservedInput();
      envChain = `[1:a:0]${buildPreservedFilterBody(preservedEnv, durNum, -10)}[env]`;
      voxIdx = 2;
    } else {
      envChain = `[0:a:0]${clipTempoPrefix}apad=whole_dur=${durNum},volume=-10dB[env]`;
    }
    pushSpeechInputArgs(inputArgs, speechAbs, speechOffsetSec, speechTrimEndSec);
    return [
      ...inputArgs,
      "-filter_complex",
      `${envChain};[${voxIdx}:a:0]asetpts=PTS-STARTPTS,apad=whole_dur=${durNum},volume=1.0[vox];[env][vox]amix=inputs=2:duration=longest:dropout_transition=0.2:normalize=0[aout]`,
      "-map", "0:v:0", "-map", "[aout]", "-vf", vf, "-t", dur,
    ];
  }
  if (audioContract === "native_audio" && preservedEnv) {
    pushPreservedInput();
    const af = `${buildPreservedFilterBody(preservedEnv, durNum, 0)}${fadeTail}`;
    return [...inputArgs, "-map", "0:v:0", "-map", "1:a:0", "-vf", vf, "-af", af, "-t", dur];
  }
  if (audioContract !== "native_audio" && speechAbs) {
    pushSpeechInputArgs(inputArgs, speechAbs, speechOffsetSec, speechTrimEndSec);
    return [...inputArgs, "-map", "0:v:0", "-map", "1:a:0", "-vf", vf, "-af", `apad=whole_dur=${durNum}${fadeTail}`, "-t", dur];
  }
  if (audioContract === "native_audio" && useClipEnv) {
    return [...inputArgs, "-map", "0:v:0", "-map", "0:a:0", "-vf", vf, "-af", `${clipTempoPrefix}apad=whole_dur=${durNum}${fadeTail}`, "-t", dur];
  }
  inputArgs.push("-f", "lavfi", "-t", dur, "-i", "anullsrc=r=48000:cl=stereo");
  return [...inputArgs, "-map", "0:v:0", "-map", "1:a:0", "-vf", vf, "-af", `apad=whole_dur=${durNum}`, "-t", dur];
}

export async function renderShotSegment(params: {
  dir: string;
  index: number;
  shot: Shot;
  take: Take;
  speechTake: Take | null;
  projectDir: string;
  aspectRatio: AspectRatio;
  ffmpegPath: string;
  ffprobePath: string;
  overrideDurationSec?: number;
  reframe?: ReframeParams;
  colorGradePreset?: ColorGradePreset;
  encoderId?: HardwareEncoderId;
  explicitAudioContract?: ShotAudioContract | null;
  onSources?: (sources: import("../../shared/types/delivery-usage").RenderAudio) => void;
  onCacheResult?: (info: { cacheKey: string; cached: boolean }) => void;
  signal?: AbortSignal;
}): Promise<string> {
  const {
    dir, index, shot, take, speechTake, projectDir, aspectRatio,
    ffmpegPath, ffprobePath, overrideDurationSec,
    colorGradePreset = "none", encoderId = "libx264", explicitAudioContract, onCacheResult, signal,
  } = params;
  const reframe = params.reframe ?? shot.reframe ?? undefined;
  const segName = `seg_${String(index).padStart(3, "0")}.mp4`;
  const segAbsPath = path.join(dir, segName);
  const win = resolveShotTrimWindow(shot);
  const durNum =
    overrideDurationSec && Number.isFinite(overrideDurationSec) && overrideDurationSec > win.effectiveDurationSec
      ? Number(overrideDurationSec.toFixed(2))
      : win.effectiveDurationSec;
  const dur = String(durNum);
  const [w, h] = videoDimensions(aspectRatio);

  const visualAbs = resolveConfinedMediaPath(projectDir, take.mediaPath);
  if (!visualAbs || !existsSync(visualAbs)) {
    throw new Error(`镜头「${shot.title}」的素材文件不存在：${take.mediaPath}`);
  }

  // Resolve the mode before inspecting or suppressing the preserved native source.
  const rawSpeechAbs = shot.audioMode !== "native_dialogue" && speechTake
    ? resolveConfinedMediaPath(projectDir, speechTake.mediaPath)
    : null;
  const speechOffsetSec = Math.max(0, Number(shot.speechOffsetSec ?? 0) || 0);
  const speechTrimEndSec =
    shot.speechTrimEndSec !== null && shot.speechTrimEndSec !== undefined && Number.isFinite(shot.speechTrimEndSec)
      ? Math.max(0, Number(shot.speechTrimEndSec))
      : null;

  let speechDur = speechTake?.durationSec && Number.isFinite(speechTake.durationSec) ? speechTake.durationSec : null;
  let speechAbs: string | null = rawSpeechAbs && existsSync(rawSpeechAbs) ? rawSpeechAbs : null;
  if (speechAbs && speechTrimEndSec !== null && speechTrimEndSec <= speechOffsetSec + 0.01) {
    speechAbs = null;
  } else if (speechAbs && speechOffsetSec > 0.005) {
    try {
      const sInfo = await probeMedia(speechAbs, ffprobePath, signal);
      const probed = resolveEffectiveAudioDurationSec(sInfo);
      if (probed !== null && probed > 0) speechDur = probed;
    } catch {
      // Keep metadata duration fallback
    }
    if (speechDur !== null && speechOffsetSec >= speechDur - 0.02) speechAbs = null;
  }

  let preservedEnv: ResolvedPreservedEnv | null = null;
  const activePreserved = resolveActivePreservedNativeAudio(shot, Boolean(speechAbs));
  if (activePreserved) {
    const rawPna = resolveConfinedMediaPath(projectDir, activePreserved.mediaPath);
    if (rawPna && existsSync(rawPna)) {
      try {
        const pnaInfo = await probeMedia(rawPna, ffprobePath, signal);
        const trimInSec = Math.max(0, Number(activePreserved.trimInSec ?? 0) || 0);
        const trimOutSec = Math.max(trimInSec, Number(activePreserved.trimOutSec ?? 0) || 0);
        const sourceDurSec = Number(Math.max(0, trimOutSec - trimInSec).toFixed(3));
        const offsetSec = Math.max(0, Number(activePreserved.offsetSec ?? 0) || 0);
        const playbackRate = Number(Math.max(0.5, Math.min(2, Number(activePreserved.playbackRate ?? 1) || 1)).toFixed(2));
        const gainDb = Number.isFinite(activePreserved.gainDb) ? Number(activePreserved.gainDb) : 0;
        if (pnaInfo.streams?.some((s) => s.codec_type === "audio") && sourceDurSec > 0.02 && offsetSec < durNum - 0.01) {
          preservedEnv = { absPath: rawPna, trimInSec, sourceDurSec, offsetSec, playbackRate, gainDb, mediaSha256: activePreserved.mediaSha256 };
        }
      } catch {
        preservedEnv = null;
      }
    }
  }

  const isVideo = isVideoMediaPath(visualAbs);
  // Video preserves source camera movement. Recheck any added shake even on a cache hit.
  if (isVideo && hasDynamicPostMotion(shot)) {
    const review = readShotMotionReviewFromProjectDir(projectDir, shot.id);
    const decision = verifyMotionReviewMediaIntegrity({ dirPath: projectDir }, shot, take, review);
    if (!decision.allowDynamicShake || !decision.reviewValid) {
      throw new Error(decision.blockingReason ?? "视频震屏授权已失效，请重新复核运动。");
    }
  }
  const isSvg = !isVideo && isSvgPlaceholderPath(visualAbs);
  const card = isSvg && rhythmReceipt(take) ? rhythmCaption(shot, durNum) : null;
  const cardText = card ? [card.tag, card.title, card.text].map(value => {
    const cap = aspectRatio === "9:16" ? 18 : 32;
    const chars = Array.from(value.replace(/\s+/gu, " ").trim());
    return chars.length > cap ? chars.slice(0, cap - 1).join("") + "…" : chars.join("");
  }) : null;
  let videoInfo: ProbedMediaInfo | null = null;
  let hasClipAudio = false;
  if (isVideo) {
    videoInfo = await probeMedia(visualAbs, ffprobePath, signal);
    hasClipAudio = Boolean(videoInfo.streams?.some((s) => s.codec_type === "audio"));
  }

  // FIX-07: Resolve explicit / automatic 3-way audio contract (native_audio / silent_tts / env_plus_tts)
  // When nativeAudioEnabled === false, strictly mute the video clip's own audio while honoring shot.preservedNativeAudio.
  const useClipEnv = hasClipAudio && (shot.nativeAudioEnabled ?? true);
  const audioContract = resolveShotAudioContract({
    explicitContract: explicitAudioContract,
    audioMode: shot.audioMode,
    hasClipAudio: useClipEnv || Boolean(preservedEnv),
    hasSpeechTake: Boolean(speechAbs),
    hasPreservedAmbient: Boolean(preservedEnv),
  });

  // Use the same resolved files for cached and newly encoded segments.
  const withSpeech = audioContract !== "native_audio" && Boolean(speechAbs);
  const withEnv = audioContract === "native_audio" || (audioContract === "env_plus_tts" && withSpeech);
  params.onSources?.({
    basis: "segment_plan", crossShotReviewRequired: true,
    native: !withEnv ? null : preservedEnv ? {
      id: activePreserved?.sourceTakeId ?? null, hash: preservedEnv.mediaSha256,
      delaySec: preservedEnv.offsetSec, playbackRate: preservedEnv.playbackRate,
      from: preservedEnv.trimInSec, to: preservedEnv.trimInSec +
        Math.min(preservedEnv.sourceDurSec, Math.max(0, durNum - preservedEnv.offsetSec) * preservedEnv.playbackRate),
    } : useClipEnv ? { id: take.id, hash: take.mediaSha256, from: win.trimInSec, to: win.trimOutSec,
      delaySec: 0, playbackRate: win.playbackRate } : null,
    preserved: withEnv && Boolean(preservedEnv),
    speech: withSpeech && speechTake ? { id: speechTake.id, hash: speechTake.mediaSha256,
      delaySec: 0, playbackRate: 1, from: speechOffsetSec,
      to: speechTrimEndSec === null && speechDur === null ? null :
        Math.min(speechOffsetSec + durNum, speechTrimEndSec ?? Infinity, speechDur ?? Infinity) } : null,
  });

  // FIX-07 + v2.4: Content-addressed per-shot segment cache under projectDir/.cache/segments
  const cacheDir = path.join(projectDir, ".cache", "segments");
  const cacheKey = computeSegmentCacheKey({
    sourceSha256: take.mediaSha256 || `${take.id}:${take.mediaPath}`,
    trimInSec: win.trimInSec,
    trimOutSec: win.trimOutSec,
    effectiveDurationSec: durNum,
    aspectRatio,
    fps: "30",
    cameraMove: shot.cameraMove,
    reframe,
    playbackRate: win.playbackRate,
    freezeTailSec: win.freezeTailSec,
    impactFx: shot.impactFx ?? "none",
    frameCadence: shot.frameCadence ?? "native",
    colorGradePreset,
    speechSha256: speechAbs ? (speechTake?.mediaSha256 ?? speechTake?.id ?? null) : null,
    speechOffsetSec: speechAbs ? speechOffsetSec : 0,
    speechTrimEndSec: speechAbs ? speechTrimEndSec : null,
    preservedNativeAudio: preservedEnv
      ? {
          mediaSha256: preservedEnv.mediaSha256,
          trimInSec: preservedEnv.trimInSec,
          trimOutSec: Number((preservedEnv.trimInSec + preservedEnv.sourceDurSec).toFixed(3)),
          offsetSec: preservedEnv.offsetSec,
          playbackRate: preservedEnv.playbackRate,
          gainDb: preservedEnv.gainDb,
        }
      : null,
    audioContract,
    useClipAudio: useClipEnv,
    subtitleText: cardText ? JSON.stringify(cardText) : isSvg ? `${shot.title}:${take.versionNumber}` : "",
    subtitleStyle: "seg-v3",
  });
  const cachedPath = getCachedSegmentPath(cacheDir, cacheKey);
  if (cachedPath) {
    copyFileSync(cachedPath, segAbsPath);
    onCacheResult?.({ cacheKey, cached: true });
    return segName;
  }

  const rateVideoFilter = buildPlaybackRateVideoFilter(win.playbackRate);
  const rateAudioFilter = buildPlaybackRateAudioFilter(win.playbackRate);
  let baseArgs: string[] = [];

  if (isVideo && videoInfo) {
    const rawClipDur = resolveEffectiveVideoDurationSec(videoInfo) ?? 0;
    const availSource = Math.max(0, Math.min(win.sourceDurationSec, Math.max(0, rawClipDur - win.trimInSec)));
    const activeDur = availSource > 0 ? availSource / win.playbackRate : 0;
    const padSec =
      Math.max(win.freezeTailSec, Number.isFinite(activeDur) && activeDur > 0 && activeDur + 0.05 < durNum ? durNum - activeDur + 0.5 : 0) +
      (win.freezeTailSec > 0.05 ? 0.5 : 0);
    const normVf = buildNormalizedVideoFilter({ aspectRatio, fps: "30", reframe, padTailSec: padSec });
    const speedNormVf = [`trim=duration=${win.sourceDurationSec},setpts=PTS-STARTPTS`, rateVideoFilter, normVf].filter(Boolean).join(",");
    const vf = appendCinematicVideoFilters(speedNormVf, { aspectRatio, colorGradePreset, impactFx: shot.impactFx, frameCadence: shot.frameCadence });

    const inputArgs: string[] = [...BASE_FFMPEG];
    if (win.trimInSec > 0.01) inputArgs.push("-ss", String(win.trimInSec));
    // Bound only the selected video/native-audio input. The following independent speech input
    // retains its full speech-preserving duration; tpad/apad extend the selected content.
    inputArgs.push("-t", String(win.sourceDurationSec), "-i", visualAbs);
    const clipTempoPrefix = `atrim=duration=${win.sourceDurationSec},asetpts=PTS-STARTPTS,${rateAudioFilter ? `${rateAudioFilter},` : ""}`;
    baseArgs = appendSegmentAudioArgs({
      inputArgs, vf, dur, durNum, audioContract, useClipEnv, clipTempoPrefix,
      preservedEnv, speechAbs, speechOffsetSec, speechTrimEndSec, antiClickFade: true,
    });
  } else if (isSvg) {
    const { bgHex, label } = extractSvgCardMeta(visualAbs, shot, take);
    const cardAss = `card_${String(index).padStart(3, "0")}.ass`;
    const fontInfo = resolveBundledFontInfo();
    const assContent =
      buildAssHeader(aspectRatio, "white", fontInfo.fontFamily) +
      `Dialogue: 0,0:00:00.00,0:59:59.00,Default,,0,0,0,,{\\an5\\pos(${Math.round(w / 2)},${Math.round(h / 2)})\\fs${aspectRatio === "9:16" ? 56 : 64}}${cardText ? cardText.map(escapeAssText).join("\\N") : escapeAssText(label)}\n`;
    await writeFile(path.join(dir, cardAss), assContent, "utf8");
    const svgVf = appendCinematicVideoFilters(buildAssFilterArg(cardAss), { aspectRatio, colorGradePreset, impactFx: shot.impactFx, frameCadence: shot.frameCadence });
    const inputArgs: string[] = [...BASE_FFMPEG, "-f", "lavfi", "-t", dur, "-i", `color=c=${bgHex}:s=${w}x${h}:r=30`];
    baseArgs = appendSegmentAudioArgs({
      inputArgs, vf: svgVf, dur, durNum, audioContract, useClipEnv: false, clipTempoPrefix: "",
      preservedEnv, speechAbs, speechOffsetSec, speechTrimEndSec, antiClickFade: false,
    });
  } else {
    const hasCustomReframe =
      Boolean(reframe) && ((reframe?.zoom ?? 1) > 1.001 || Math.abs(reframe?.panX ?? 0) > 0.001 || Math.abs(reframe?.panY ?? 0) > 0.001);
    const baseMotion = hasCustomReframe ? buildNormalizedVideoFilter({ aspectRatio, fps: "30", reframe }) : buildRasterMotionFilter(aspectRatio, shot.cameraMove, durNum, 30);
    const motionFilter = appendCinematicVideoFilters(baseMotion, { aspectRatio, colorGradePreset, impactFx: shot.impactFx, frameCadence: shot.frameCadence });
    const inputArgs: string[] = [...BASE_FFMPEG, "-framerate", "30", "-loop", "1", "-t", dur, "-i", visualAbs];
    baseArgs = appendSegmentAudioArgs({
      inputArgs, vf: motionFilter, dur, durNum, audioContract, useClipEnv: false, clipTempoPrefix: "",
      preservedEnv, speechAbs, speechOffsetSec, speechTrimEndSec, antiClickFade: false,
    });
  }

  const tailArgs = [...AUDIO_ENC, segName];
  await runWithVideoEncoderFallback({
    ffmpegPath, encoderId, cwd: dir,
    run: (bin, runArgs, opts) => runMediaBinary(bin, runArgs, { ...opts, signal }),
    buildArgs: (videoEncArgs) => [...baseArgs, ...videoEncArgs, ...tailArgs],
  });
  storeCachedSegment(cacheDir, cacheKey, segAbsPath);
  onCacheResult?.({ cacheKey, cached: false });
  return segName;
}
