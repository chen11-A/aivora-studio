import { isAmbientOnlyPreservedAudioTake, resolveEffectiveSpeechTake } from "./speech-selection";
import { deterministicDigestHex } from "./script-sync";
import type { Episode, ProjectWorkspace } from "./types/domain";

export const EPISODE_SUBTITLE_CLOCK_FIXED = "clock-fixed";

/** Only the inputs that affect cut position are included. A caption edit, BGM edit,
 * or visual selection with the same source timing must not invalidate the track. */
export function episodeSubtitleCutDigest(workspace: ProjectWorkspace, episodeId: string): string {
  const takes = new Map(workspace.takes.map((take) => [take.id, take]));
  const shots = workspace.shots.filter((shot) => shot.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  return deterministicDigestHex(JSON.stringify(shots.map((shot, index) => {
    const selected = shot.selectedSpeechTakeId ? takes.get(shot.selectedSpeechTakeId) : undefined;
    const speech = resolveEffectiveSpeechTake(shot, selected ? [selected] : [], workspace.assets).take;
    // The planner cannot extend the picture from an ambient-only or ineligible take.
    const timedSpeech = speech && !isAmbientOnlyPreservedAudioTake(speech) ? speech : null;
    const dissolve = index < shots.length - 1 && shot.seamTransitionType === "dissolve";
    return [
      shot.id, shot.durationSec, shot.trimInSec, shot.trimOutSec,
      shot.playbackRate ?? 1, shot.freezeTailSec ?? 0,
      dissolve ? (shot.seamTransitionSec ?? 0.4) : 0,
      timedSpeech ? [timedSpeech.id, timedSpeech.mediaPath, timedSpeech.mediaSha256,
        timedSpeech.durationSec ?? null, shot.speechOffsetSec ?? 0, shot.speechTrimEndSec ?? null] : null,
    ];
  })));
}

export function isEpisodeSubtitleTrackStale(workspace: ProjectWorkspace, episode: Episode | undefined): boolean {
  return Boolean(episode?.subtitleCues?.length && episode.subtitleCutDigest &&
    episode.subtitleCutDigest !== EPISODE_SUBTITLE_CLOCK_FIXED &&
    episode.subtitleCutDigest !== episodeSubtitleCutDigest(workspace, episode.id));
}

export function effectiveEpisodeSubtitleCues(workspace: ProjectWorkspace, episodeId: string) {
  const episode = workspace.episodes.find((item) => item.id === episodeId);
  return isEpisodeSubtitleTrackStale(workspace, episode) ? [] : (episode?.subtitleCues ?? []);
}
