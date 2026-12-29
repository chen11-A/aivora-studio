import { resolveActivePreservedNativeAudio, resolveActiveVisualTake } from "../../shared/media-selection";
import { resolveEffectiveSpeechTake } from "../../shared/speech-selection";
import type { PreservedNativeAudio, ProjectWorkspace, Shot } from "../../shared/types/domain";
import { resolveShotAudioContract } from "./audio-contract";
import { probeMedia } from "./export-segment";
import { resolveConfinedMediaPath } from "./media-protocol";
import { resolveStreamDurationSec } from "./stream-duration";

// Match renderShotSegment. A selected but suppressed dub must not hide a
// retained native line, and preserved dialogue must not re-enter under a dub.
export function jianyingAudio(ws: ProjectWorkspace, shot: Shot) {
  const visual = resolveActiveVisualTake(shot, ws.takes);
  const speech = shot.audioMode === "native_dialogue" ? null : resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
  const preserved = shot.audioMode === "tts_dub" ? null : resolveActivePreservedNativeAudio(shot, !!speech);
  const clip = visual?.kind === "video" && visual.hasAudio !== false && shot.nativeAudioEnabled !== false;
  const contract = resolveShotAudioContract({
    audioMode: shot.audioMode, hasSpeechTake: !!speech,
    hasClipAudio: clip || !!preserved, hasPreservedAmbient: !!preserved,
  });
  return { speech, preserved, contract };
}

// Check the actual streams while preparing the desktop handoff. Container
// duration can belong to the picture and cannot establish available sound.
export async function checkJianyingAudio(ws: ProjectWorkspace, episodeId: string, ffprobe: string) {
  const durations = new Map<string, number>();
  for (const shot of ws.shots) {
    if (shot.episodeId !== episodeId) continue;
    const { preserved, speech } = jianyingAudio(ws, shot);
    if (!preserved) continue;
    for (const media of [preserved, speech]) {
      if (!media || durations.has(media.mediaPath)) continue;
      const file = resolveConfinedMediaPath(ws.dirPath, media.mediaPath);
      if (!file) throw new Error(`镜头「${shot.title}」的保留原声或配音路径不可用，请重新绑定。`);
      const info = await probeMedia(file, ffprobe);
      const duration = resolveStreamDurationSec(info.streams?.find(stream => stream.codec_type === "audio"));
      if (!duration || duration <= 0)
        throw new Error(`镜头「${shot.title}」保留原声或配音缺少可核实的音轨，无法交接剪映草稿。`);
      durations.set(media.mediaPath, duration);
    }
    if (durations.get(preserved.mediaPath)! + 0.001 < preserved.trimOutSec)
      throw new Error(`镜头「${shot.title}」保留原声短于源出点，请重新核实声音范围。`);
  }
  return durations;
}

/** The MP4 graph seeks in the original source clock, applies tempo once,
 * delays in the target clock, and attenuates ambience by 10 dB under VO. */
export function preservedSegment(p: PreservedNativeAudio, mixed: boolean, startUs: number, durationUs: number) {
  const delay = Math.round(p.offsetSec * 1000) * 1000;
  const speed = Number(p.playbackRate.toFixed(2));
  const available = Math.round(Number((p.trimOutSec - p.trimInSec).toFixed(3)) * 1_000_000);
  const play = Math.min(durationUs - delay, Math.round(available / speed));
  if (available <= 20_000 || durationUs - delay <= 10_000 || play <= 0)
    throw new Error("保留原声的有效播放范围为空或过短，请检查源裁点和延迟。");
  const db = p.gainDb - (mixed ? 10 : 0);
  const volume = Math.abs(db) <= 0.01 ? 1 : 10 ** (Number(db.toFixed(2)) / 20);
  if (volume > 2) throw new Error("保留原声增益超出剪映草稿可用范围，请使用 MP4 核对混音。");
  const sourceStart = p.trimInSec > 0.005 ? Math.round(Number(p.trimInSec.toFixed(3)) * 1_000_000) : 0;
  return {
    speed, volume: Number(volume.toFixed(6)),
    source_timerange: { start: sourceStart, duration: Math.min(available, Math.round(play * speed)) },
    target_timerange: { start: startUs + delay, duration: play },
  };
}

export function assertMixedHandoff(shots: readonly Shot[], index: number) {
  for (const i of [index - 1, index]) {
    if (i < 0 || i + 1 >= shots.length) continue;
    const shot = shots[i]!;
    if ((shot.seamTransitionType ?? "cut") !== "cut" || Math.abs(shot.audioJcutSec ?? 0) >= 0.05)
      throw new Error(`镜头「${shots[index]!.title}」的保留环境声和配音涉及跨镜混音，剪映草稿无法还原。请用 MP4 核对声音，或导出精剪包中的带声切片。`);
  }
}
