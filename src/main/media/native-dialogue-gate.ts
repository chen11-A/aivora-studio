import { sha256FileSyncChunked } from "../storage/cas-file";
import { existsSync } from "node:fs";
import { resolveActivePreservedNativeAudio, resolveShotTrimWindow } from "../../shared/media-selection";
import type { Shot, Take } from "../../shared/types/domain";
import { probeMedia } from "./export-segment";
import { runMediaBinary } from "./ffmpeg-locator";
import { resolveConfinedMediaPath } from "./media-protocol";

// Measure the exact trim in one decode. A peak alone incorrectly passes stationary hiss.
// This conservative noise screen is not transcription or a test of intelligibility.
const dialogueFilter = [
  "aresample=16000", "highpass=f=120", "lowpass=f=3800", "asetnsamples=n=1600:p=0",
  "astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level+RMS_level",
  "ametadata=mode=print", "volumedetect",
].join(",");

function stationaryNoise(log: string): boolean {
  const values = (key: string) => Array.from(
    log.matchAll(new RegExp("lavfi\\.astats\\.Overall\\." + key + "=(-?[0-9.]+|-inf)", "g")),
    (m) => m[1] === "-inf" ? -Infinity : Number(m[1]),
  );
  const rms = values("RMS_level");
  const peaks = values("Peak_level");
  if (rms.length < 5 || peaks.length !== rms.length) return false;
  const crest = peaks.map((peak, i) => peak - rms[i]!).sort((a, b) => a - b);
  rms.sort((a, b) => a - b);
  const low = rms[Math.floor(rms.length * 0.1)]!;
  const high = rms[Math.ceil(rms.length * 0.9) - 1]!;
  return high - low <= 2 && crest[Math.floor(crest.length / 2)]! >= 7;
}

/** Check the selected, trimmed source; an unused speech take must not stand in for native dialogue. */
export async function validateNativeDialogueSources(input: {
  shots: Array<{ shot: Shot; take: Take | null; speechTake: Take | null }>;
  projectDir: string;
  ffmpegPath: string;
  ffprobePath: string;
  signal?: AbortSignal;
}): Promise<string | null> {
  for (const { shot, take, speechTake: selectedSpeech } of input.shots) {
    if (!shot.dialogue.trim() && shot.dialogueTurns?.some(turn => turn.text.trim())) {
      return `镜头「${shot.title}」的逐句对白与空台词不一致，请重新核对。`;
    }
    const speechTake = shot.audioMode === "native_dialogue" ? null : selectedSpeech;
    if (shot.dialogue.trim() && (shot.audioMode === "tts_dub" || shot.audioMode === "ambient_plus_vo") && !speechTake) {
      return `镜头「${shot.title}」选择了配音但没有可用对白配音，请先选择或生成配音。`;
    }
    if (shot.dialogue.trim() && speechTake) {
      const speech = resolveConfinedMediaPath(input.projectDir, speechTake.mediaPath);
      if (!speech || !existsSync(speech)) return `镜头「${shot.title}」的配音文件不存在。`;
      try {
        if (!speechTake.mediaSha256?.trim()) return `镜头「${shot.title}」缺少配音文件摘要，请重新导入并试听。`;
        if (sha256FileSyncChunked(speech) !== speechTake.mediaSha256) {
          return `镜头「${shot.title}」的配音文件已变化，请重新导入并试听。`;
        }
        const offset = Math.max(0, shot.speechOffsetSec ?? 0);
        const end = shot.speechTrimEndSec;
        if (end != null && end <= offset) return `镜头「${shot.title}」的配音裁剪范围为空。`;
        const duration = end == null ? [] : ["-t", String(end - offset)];
        const decoded = await runMediaBinary(input.ffmpegPath, ["-hide_banner", "-nostdin", "-ss", String(offset), "-i", speech, ...duration, "-map", "0:a:0", "-af", dialogueFilter, "-f", "null", "-"], { signal: input.signal });
        if (stationaryNoise(decoded.stderr)) return `镜头「${shot.title}」的配音疑似只有持续底噪，请检查对白。`;
        const peakText = /max_volume:\s*(-?\d+(?:\.\d+)?|-inf)\s*dB/i.exec(decoded.stderr)?.[1];
        const peak = peakText === "-inf" ? -Infinity : Number(peakText);
        if (!peakText || Number.isNaN(peak) || peak <= -70) return `镜头「${shot.title}」的配音没有检测到有效声音。`;
      } catch (error) {
        if (input.signal?.aborted) throw error;
        return `镜头「${shot.title}」的配音无法解码，请检查素材。`;
      }
    }
    if (!shot.dialogue.trim() || speechTake) continue;
    const preserved = resolveActivePreservedNativeAudio(shot, false);
    const voicedPreserved = preserved && preserved.capturedDialogue.trim() === shot.dialogue.trim() ? preserved : null;
    const source = voicedPreserved
      ? resolveConfinedMediaPath(input.projectDir, voicedPreserved.mediaPath)
      : take && resolveConfinedMediaPath(input.projectDir, take.mediaPath);
    if ((!voicedPreserved && (!(shot.nativeAudioEnabled ?? true) || !take || take.kind !== "video")) || !source || !existsSync(source)) {
      return `镜头「${shot.title}」的原声对白没有可用音源，请选择有声视频或切换配音。`;
    }
    try {
      const expected = voicedPreserved ? voicedPreserved.mediaSha256 : take?.mediaSha256;
      if (!expected?.trim()) return `镜头「${shot.title}」缺少原声文件摘要，请重新导入并试听。`;
      if (sha256FileSyncChunked(source) !== expected) {
        return `镜头「${shot.title}」的原声文件已变化，请重新导入并试听。`;
      }
      const sourceInfo = await probeMedia(source, input.ffprobePath, input.signal);
      if (!sourceInfo.streams?.some((stream) => stream.codec_type === "audio")) {
        return `镜头「${shot.title}」的原声视频没有音轨，请选择有声视频或切换配音。`;
      }
      const win = resolveShotTrimWindow(shot);
      const start = voicedPreserved?.trimInSec ?? win.trimInSec;
      const duration = voicedPreserved ? voicedPreserved.trimOutSec - voicedPreserved.trimInSec : win.sourceDurationSec;
      const decoded = await runMediaBinary(input.ffmpegPath, ["-hide_banner", "-nostdin", "-ss", String(start), "-i", source, "-t", String(duration), "-map", "0:a:0", "-af", dialogueFilter, "-f", "null", "-"], { signal: input.signal });
      if (stationaryNoise(decoded.stderr)) return `镜头「${shot.title}」的原声疑似只有持续底噪，请检查对白。`;
      const peakText = /max_volume:\s*(-?\d+(?:\.\d+)?|-inf)\s*dB/i.exec(decoded.stderr)?.[1];
      const peak = peakText === "-inf" ? -Infinity : Number(peakText);
      if (!peakText || Number.isNaN(peak) || peak <= -70) {
        return `镜头「${shot.title}」的原声对白没有检测到有效声音，请检查裁剪和音源。`;
      }
    } catch (error) {
      if (input.signal?.aborted) throw error;
      return `镜头「${shot.title}」的原声音源无法验证，请检查素材。`;
    }
  }
  return null;
}
