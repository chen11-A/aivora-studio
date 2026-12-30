import { compileTimeline, type TimelineDocument, type TimelineTrack } from "../timeline";
import { compileVoiceTracks, type MeasuredVoiceAsset } from "./compile";
import type { SubtitleDocument } from "./types";

/** Tracks from explicit Apply Subtitle Voice are derived from line/source/language.
 * Unrelated audio is authored in absolute episode time and is not moved.
 */
export function isSubtitleVoiceTrack(trackId: string): boolean {
  return trackId.startsWith("subtitle-voice:");
}
/** Remove placements only. Source assets, subtitle bindings and unrelated tracks stay intact. */
export function withoutAppliedSubtitleVoices(timeline: TimelineDocument): TimelineDocument {
  return { ...timeline, tracks: timeline.tracks.filter((track) => track.kind !== "audio" || !isSubtitleVoiceTrack(track.id)) };
}

function sameTracks(actual: readonly TimelineTrack[], expected: readonly TimelineTrack[], compareStart = true): boolean {
  if (actual.length !== expected.length) return false;
  return expected.every((track) => {
    const current = actual.find((item) => item.id === track.id);
    if (!current || current.kind !== track.kind || current.muted !== track.muted || current.clips.length !== track.clips.length) return false;
    return track.clips.every((clip, i) => {
      const a = current.clips[i]!;
      return a.id === clip.id && a.assetId === clip.assetId && a.sourceInTick === clip.sourceInTick &&
        a.sourceOutTick === clip.sourceOutTick && (!compareStart || a.timelineStartTick === clip.timelineStartTick) &&
        a.audioRole === clip.audioRole && a.muted === clip.muted && (a.gain ?? 1) === (clip.gain ?? 1) && (a.pan ?? 0) === (clip.pan ?? 0);
    });
  });
}

/** A changed language, manual move, old coordinate basis or source identity must
 * be explicitly reapplied. Do not render dated subtitle-owned voice as current.
 */
export function assertAppliedSubtitleVoices(
  timeline: TimelineDocument, document: SubtitleDocument | undefined, assets: readonly MeasuredVoiceAsset[],
): void {
  const owned = timeline.tracks.filter((track) => isSubtitleVoiceTrack(track.id));
  if (owned.length === 0) return; // Imported voice may not have been adopted.
  if (!document) throw new Error("存在旧字幕配音轨，但当前分集没有字幕依据，请重新应用字幕配音，或在字幕面板移除已应用的字幕配音轨。");
  let expected: TimelineTrack[];
  try {
    expected = compileVoiceTracks(document, compileTimeline(withoutAppliedSubtitleVoices(timeline)), assets);
  } catch (error) {
    throw new Error("已应用字幕配音依据需要重新复核：" + (error instanceof Error ? error.message : String(error)));
  }
  if (!sameTracks(owned, expected)) throw new Error("已应用字幕配音时序或语种已变更，请重新应用字幕配音，或在字幕面板移除已应用的字幕配音轨。");
}

/** Before an authored picture edit strip only the currently applied/verified
 * derived tracks. After editing, rebuild them in the new source-coordinate
 * mapping, then submit the complete value as one command (one Undo). No speech
 * retiming, truncation or source replacement is inferred.
 */
export function editPictureWithSubtitleVoices(
  timeline: TimelineDocument, document: SubtitleDocument | undefined, assets: readonly MeasuredVoiceAsset[],
  edit: (picture: TimelineDocument) => TimelineDocument,
): TimelineDocument {
  const owned = timeline.tracks.filter((track) => isSubtitleVoiceTrack(track.id));
  if (owned.length === 0) return edit(timeline);
  assertAppliedSubtitleVoices(timeline, document, assets);
  const picture = edit(withoutAppliedSubtitleVoices(timeline));
  const expected = compileVoiceTracks(document!, compileTimeline(picture), assets);
  // Same voice assets and source ranges only; a language/revision change is a
  // separate explicit action. This edit must preserve the already applied lines.
  if (!sameTracks(owned, expected, false)) throw new Error("剪辑修改需要重新确认字幕配音素材，不自动移除或替换。");
  const next: TimelineDocument = { ...picture, tracks: [...picture.tracks, ...expected] };
  compileTimeline(next); // no hidden overlap or clip outside presentation
  return next;
}
