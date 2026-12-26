import { inkTextIssue, quotedReading, readingInterval, readingTarget } from "./reading-plan";
import { resolveShotTrimWindow, isRhythmPath, isSvgPlaceholderPath, resolveActiveVisualTake, resolveEffectiveSpeechTake, resolvePreviewVisualTake } from "./media-selection";
import { failedDeliveryReview, FAILED_DELIVERY_REVIEW } from "./media-selection";
import { retakeReleaseIssue, type CheckReleaseFile } from "./retake-release";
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

export function episodeReviewIssue(ws: ProjectWorkspace, episodeId: string, verify?: CheckReleaseFile) {
  for (const shot of ws.shots) {
    if (shot.episodeId !== episodeId) continue;
    const visual = deliveryVisual(ws, shot);
    const issue = failedDeliveryReview(visual) ? FAILED_DELIVERY_REVIEW :
      retakeReleaseIssue(ws.project.id, shot, ws.takes, visual, verify);
    if (issue) return "「" + shot.title + "」" + issue;
  }
  return null;
}

export function deliverySelectionIssue(ws: ProjectWorkspace, shot: Shot, formal: boolean, verify?: CheckReleaseFile) {
  const visual = deliveryVisual(ws, shot);
  if (!visual) return "请先采用画面。未采用候选仅供对比审看。";
  if (!formal) return null;
  if (failedDeliveryReview(visual)) return FAILED_DELIVERY_REVIEW;
  const release = retakeReleaseIssue(ws.project.id, shot, ws.takes, visual, verify);
  if (release) return release;
  if (isSvgPlaceholderPath(visual.mediaPath)) return "占位画面仅可试片，请先采用正式画面。";
  const lock = visual.inkProtection;
  if (lock === null) return "保护记录损坏，请重新核对原片与候选。";
  if (lock?.origin === "paper-ink") {
    const reading = lock.reading;
    if (lock.candidateSha !== visual.mediaSha256 || !reading || reading.clearFrames === null)
      return "缺少双遮罩或纸面阅读证据，只可作对照。";
    const ticks = reading.clearTicks;
    if (!ticks || ticks.length !== lock.count) return "缺少逐帧可读区间，请重新标记遮挡。";
    const text = quotedReading(shot);
    let ink;
    try { ink = JSON.parse(visual.promptSnapshot); } catch { ink = null; }
    const issue = inkTextIssue(shot, ink?.text);
    if (issue) return ink?.glass ? issue.replace("纸面叠字", "玻璃店标") : issue;
    if (text && (ink?.takeId !== lock.sourceTakeId || ink.sha !== lock.sourceSha))
      return "叠字原片与阅读证据不一致，请重新核对。";
    const target = Math.max(reading.targetSec, text ? readingTarget(text) : 0);
    const interval = readingInterval(shot, lock.count, target, ticks);
    if (interval.missing || reading.clearFrames < interval.required)
      return "裁后连续无遮挡仅 " + interval.seconds.toFixed(2) + " 秒，目标 " + target + " 秒。定格未计入，请确认调整镜内节拍后再审。";
  }
  if (!shot.lipsyncRequired || (!shot.dialogue.trim() && !shot.dialogueTurns?.length)) return null;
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
  } else if (shot.nativeAudioEnabled === false || visual.hasAudio !== true || !visual.mediaSha256 ||
      shot.audioMode !== "native_dialogue") {
    return "制作单要求对口型，需核对同片原声或采用与当前配音匹配的口型视频。";
  }
  return null;
}
