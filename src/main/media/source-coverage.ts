import { existsSync } from "node:fs";
import { isVideoMediaPath, resolveEffectiveSpeechTake, resolveShotTrimWindow } from "../../shared/media-selection";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { resolveShotAudioContract } from "./audio-contract";
import { probeMedia } from "./export-segment";
import { resolveConfinedMediaPath } from "./media-protocol";
import { resolveStreamDurationSec } from "./stream-duration";
import { sha256FileSyncChunked } from "../storage/cas-file";

export function sourceCoverageProblem(input: { trimOutSec: number; videoDurationSec: number | null; audioDurationSec: number | null; audioRequired: boolean }): string | null {
  if (input.videoDurationSec === null) return "无法确认视频画面实际时长，请检查素材。";
  if (input.videoDurationSec + 0.05 < input.trimOutSec) return `画面仅 ${input.videoDurationSec.toFixed(2)} 秒，短于源出点 ${input.trimOutSec.toFixed(2)} 秒；请明确调整剪点或补拍，不能自动补定格。`;
  if (input.audioRequired && input.audioDurationSec === null) return "需要播放原声，但无法确认音轨时长。";
  if (input.audioRequired && input.audioDurationSec !== null && input.audioDurationSec + 0.05 < input.trimOutSec) return `声音仅 ${input.audioDurationSec.toFixed(2)} 秒，短于源出点 ${input.trimOutSec.toFixed(2)} 秒；请核对声音或调整剪点。`;
  return null;
}

export async function checkVideoFileCoverage(input: { workspace: ProjectWorkspace; shot: Shot; file: string; ffprobePath: string; onAudio?: (hasAudio: boolean) => void; keepOriginalAudio?: boolean }): Promise<string | null> {
  const info = await probeMedia(input.file, input.ffprobePath);
  const hasVideo = Boolean(info.streams?.some((stream) => stream.codec_type === "video"));
  const hasAudio = Boolean(info.streams?.some((stream) => stream.codec_type === "audio"));
  const speech = resolveEffectiveSpeechTake(input.shot, input.workspace.takes, input.workspace.assets).take;
  const contract = resolveShotAudioContract({ audioMode: input.shot.audioMode, hasClipAudio: hasAudio, hasSpeechTake: Boolean(speech), hasPreservedAmbient: Boolean(input.shot.preservedNativeAudio) });
  const audioRequired = !input.keepOriginalAudio && input.shot.nativeAudioEnabled !== false && !input.shot.preservedNativeAudio && (contract !== "silent_tts") && (hasAudio || input.shot.audioMode === "native_dialogue");
  const win = resolveShotTrimWindow(input.shot);
  const picture = sourceCoverageProblem({ trimOutSec: win.trimOutSec, videoDurationSec: hasVideo ? resolveStreamDurationSec(info.streams?.find((stream) => stream.codec_type === "video")) : null, audioDurationSec: hasAudio ? resolveStreamDurationSec(info.streams?.find((stream) => stream.codec_type === "audio")) : null, audioRequired });
  if (picture) return picture;
  const preserved = input.shot.preservedNativeAudio;
  if (preserved) {
    const file = resolveConfinedMediaPath(input.workspace.dirPath, preserved.mediaPath);
    if (!file || !existsSync(file)) return "保留的原声文件缺失，无法核对声音覆盖。";
    if (sha256FileSyncChunked(file) !== preserved.mediaSha256) return "保留原声的文件内容已变化，请重新选择声音来源。";
    const audioInfo = await probeMedia(file, input.ffprobePath);
    const audio = resolveStreamDurationSec(audioInfo.streams?.find((stream) => stream.codec_type === "audio"));
    const span = Math.max(0, preserved.trimOutSec - preserved.trimInSec) / Math.max(0.5, preserved.playbackRate);
    if (audio === null || audio + 0.05 < preserved.trimOutSec || preserved.offsetSec + span + 0.05 < win.activePlaybackSec) return "保留的原声未覆盖当前镜头，请调整声音范围或剪点。";
  }
  input.onAudio?.(hasAudio);
  return null;
}

export async function validateEpisodeSourceCoverage(input: { workspace: ProjectWorkspace; projectDir: string; episodeId: string; ffprobePath: string; takes: Array<{ shot: Shot; take: Take | null }> }): Promise<string | null> {
  for (const { shot, take } of input.takes) {
    if (!take || !isVideoMediaPath(take.mediaPath)) continue;
    const file = resolveConfinedMediaPath(input.projectDir, take.mediaPath);
    if (!file || !existsSync(file)) return `「${shot.title}」视频文件缺失，无法核对实际时长。`;
    try {
      const problem = await checkVideoFileCoverage({ workspace: input.workspace, shot, file, ffprobePath: input.ffprobePath });
      if (problem) return `「${shot.title}」${problem}`;
    } catch { return `「${shot.title}」视频无法解码，无法核对画面和声音覆盖。`; }
  }
  return null;
}
