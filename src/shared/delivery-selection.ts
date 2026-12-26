import { resolveShotTrimWindow, isRhythmPath, isSvgPlaceholderPath, resolveActiveVisualTake, resolveEffectiveSpeechTake, resolvePreviewVisualTake } from "./media-selection";
import type { ProjectWorkspace, Shot } from "./types/domain";

// The adapter sends whole files. It cannot align a retimed or independently offset dub.
export function lipClockIssue(shot: Shot) {
  const win = resolveShotTrimWindow(shot);
  return win.playbackRate !== 1 || Math.abs(win.trimInSec - (shot.speechOffsetSec ?? 0)) > 1 / 60
    ? "口型服务使用原速整片，需将画面与配音裁入对齐并恢复原速。" : null;
}

export function deliveryVisual(ws: ProjectWorkspace, shot: Shot) {
  const active = resolveActiveVisualTake(shot, ws.takes);
  if (active) return active;
  const card = resolvePreviewVisualTake(shot, ws.takes);
  return isRhythmPath(card?.mediaPath) ? card : null;
}

export function deliverySelectionIssue(ws: ProjectWorkspace, shot: Shot, formal: boolean) {
  const visual = deliveryVisual(ws, shot);
  if (!visual) return "请先采用画面。未采用候选仅供对比审看。";
  if (!formal) return null;
  if (isSvgPlaceholderPath(visual.mediaPath)) return "占位画面仅可试片，请先采用正式画面。";
  const lock = visual.inkProtection;
  if (lock === null) return "保护记录损坏，请重新核对原片与候选。";
  if (lock?.origin === "paper-ink") {
    const reading = lock.reading;
    if (lock.candidateSha !== visual.mediaSha256 || !reading || reading.clearFrames === null)
      return "缺少双遮罩或纸面阅读证据，只可作对照。";
    const win = resolveShotTrimWindow(shot);
    const start = Math.ceil(win.trimInSec * lock.fps - 1e-6);
    const end = Math.min(lock.count, Math.floor(win.trimOutSec * lock.fps + 1e-6));
    const ticks = reading.clearTicks;
    if (!ticks || ticks.length !== lock.count) return "缺少逐帧可读区间，请重新标记遮挡。";
    const clear = ticks.slice(start, end).split("0").reduce((longest, run) => Math.max(longest, run.length), 0);
    const seconds = Math.min(clear, reading.clearFrames) / lock.fps / win.playbackRate;
    if (seconds < reading.targetSec)
      return "裁后连续无遮挡仅 " + seconds.toFixed(2) + " 秒，目标 " + reading.targetSec + " 秒。请确认调整镜内节拍后再审。";
  }
  if (!shot.lipsyncRequired || !shot.dialogue.trim()) return null;
  if (visual.kind !== "video") return "制作单要求对口型，请采用有口型的视频。";
  const speech = shot.audioMode === "native_dialogue" ? null : resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
  if (speech) {
    const timing = lipClockIssue(shot);
    if (timing) return timing;
    let binding;
    try { binding = JSON.parse(visual.promptSnapshot); } catch { binding = null; }
    if (!speech.mediaSha256 || !visual.mediaSha256 || binding?.operation !== "lipsync-v1" ||
        binding.shotId !== shot.id || binding.speechSha !== speech.mediaSha256 || binding.videoSha !== visual.mediaSha256) {
      return "制作单要求对口型，普通配音不能代替。请对当前配音完成口型同步并采用对应视频。";
    }
  } else if (shot.nativeAudioEnabled === false || visual.hasAudio === false ||
      shot.audioMode === "tts_dub" || shot.audioMode === "ambient_plus_vo") {
    return "制作单要求对口型，需核对同片原声或采用与当前配音匹配的口型视频。";
  }
  return null;
}
