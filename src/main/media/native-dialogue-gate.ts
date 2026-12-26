import { existsSync } from "node:fs";
import { resolveActivePreservedNativeAudio, resolveShotTrimWindow } from "../../shared/media-selection";
import type { Shot, Take } from "../../shared/types/domain";
import { probeMedia } from "./export-segment";
import { runMediaBinary } from "./ffmpeg-locator";
import { resolveConfinedMediaPath } from "./media-protocol";

/** Check the selected, trimmed source; an unused speech take must not stand in for native dialogue. */
export async function validateNativeDialogueSources(input: {
  shots: Array<{ shot: Shot; take: Take | null; speechTake: Take | null }>;
  projectDir: string;
  ffmpegPath: string;
  ffprobePath: string;
  signal?: AbortSignal;
}): Promise<string | null> {
  for (const { shot, take, speechTake: selectedSpeech } of input.shots) {
    const speechTake = shot.audioMode === "native_dialogue" ? null : selectedSpeech;
    if (shot.dialogue.trim() && shot.audioMode === "tts_dub" && !speechTake) {
      return `镜头「${shot.title}」选择了配音但没有可用对白配音，请先选择或生成配音。`;
    }
    if (shot.dialogue.trim() && speechTake) {
      const speech = resolveConfinedMediaPath(input.projectDir, speechTake.mediaPath);
      if (!speech || !existsSync(speech)) return `镜头「${shot.title}」的配音文件不存在。`;
      try {
        const offset = Math.max(0, shot.speechOffsetSec ?? 0);
        const end = shot.speechTrimEndSec;
        if (end != null && end <= offset) return `镜头「${shot.title}」的配音裁剪范围为空。`;
        const duration = end == null ? [] : ["-t", String(end - offset)];
        const decoded = await runMediaBinary(input.ffmpegPath, ["-hide_banner", "-nostdin", "-ss", String(offset), "-i", speech, ...duration, "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"], { signal: input.signal });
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
      const sourceInfo = await probeMedia(source, input.ffprobePath, input.signal);
      if (!sourceInfo.streams?.some((stream) => stream.codec_type === "audio")) {
        return `镜头「${shot.title}」的原声视频没有音轨，请选择有声视频或切换配音。`;
      }
      const win = resolveShotTrimWindow(shot);
      const start = voicedPreserved?.trimInSec ?? win.trimInSec;
      const duration = voicedPreserved ? voicedPreserved.trimOutSec - voicedPreserved.trimInSec : win.sourceDurationSec;
      const decoded = await runMediaBinary(input.ffmpegPath, ["-hide_banner", "-nostdin", "-ss", String(start), "-i", source, "-t", String(duration), "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"], { signal: input.signal });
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
