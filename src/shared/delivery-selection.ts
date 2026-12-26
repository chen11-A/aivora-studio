import { isRhythmPath, isSvgPlaceholderPath, resolveActiveVisualTake, resolveEffectiveSpeechTake, resolvePreviewVisualTake } from "./media-selection";
import type { ProjectWorkspace, Shot } from "./types/domain";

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
  if (!shot.lipsyncRequired || !shot.dialogue.trim()) return null;
  if (visual.kind !== "video") return "制作单要求对口型，请采用有口型的视频。";
  const speech = shot.audioMode === "native_dialogue" ? null : resolveEffectiveSpeechTake(shot, ws.takes, ws.assets).take;
  if (speech) {
    if (!speech.mediaSha256 || !visual.promptSnapshot?.startsWith("Lip-Sync [" + speech.mediaSha256 + "] ")) {
      return "制作单要求对口型，普通配音不能代替。请对当前配音完成口型同步并采用对应视频。";
    }
  } else if (shot.nativeAudioEnabled === false || visual.hasAudio === false ||
      shot.audioMode === "tts_dub" || shot.audioMode === "ambient_plus_vo") {
    return "制作单要求对口型，需核对同片原声或采用与当前配音匹配的口型视频。";
  }
  return null;
}
