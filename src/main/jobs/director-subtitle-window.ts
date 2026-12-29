import { isEpisodeSubtitleTrackStale } from "../../shared/episode-subtitle-track";
import { resolveShotTrimWindow } from "../../shared/media-selection";
import { isAmbientOnlyPreservedAudioTake, resolveEffectiveSpeechTake } from "../../shared/speech-selection";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { clampSeamTransitionSpec } from "../media/transition-composer";

// Synchronous preflight cannot probe audio. When recorded speech can extend the edit,
// bound the earliest start and latest end instead of silently assuming nominal duration.
export function episodeDisclosureProblem(ws: ProjectWorkspace, shot: Shot, forbidden: string[]) {
  if (!forbidden.length) return null;
  const ep = ws.episodes.find(e => e.id === shot.episodeId);
  if (!ep?.subtitleCues?.length) return null;
  const cues = ep.subtitleCues.filter(cue => forbidden.some(word => cue.text.includes(word)));
  if (!cues.length) return null;
  if (isEpisodeSubtitleTrackStale(ws, ep)) return "独立分集字幕含禁止提前披露的内容，字幕时钟已过期，请先核对。";
  const shots = ws.shots.filter(s => s.episodeId === shot.episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  const at = shots.findIndex(s => s.id === shot.id);
  if (at < 0) return "独立分集字幕无法定位本镜，请重读工程。";
  const spans = shots.slice(0, at + 1).map(s => {
    const min = resolveShotTrimWindow(s).effectiveDurationSec;
    const take = s.audioMode === "native_dialogue" ? null : resolveEffectiveSpeechTake(s, ws.takes, ws.assets).take;
    if (!take || isAmbientOnlyPreservedAudioTake(take)) return { min, max: min };
    const cap = s.speechTrimEndSec;
    if (cap == null) return { min, max: Infinity };
    const spoken = Math.max(0, cap - (s.speechOffsetSec ?? 0));
    return { min, max: spoken > min + 0.05 ? Number((spoken + 0.12).toFixed(2)) : min };
  });
  let start = 0, latest = 0;
  for (let i = 0; i < at; i++) {
    const a = spans[i]!, b = spans[i + 1]!, s = shots[i]!;
    const overlap = s.seamTransitionType === "dissolve" ? clampSeamTransitionSpec({
      type: "dissolve", videoDurationSec: s.seamTransitionSec ?? 0.4, audioCrossfadeMs: 80,
    }).videoDurationSec : 0;
    const cut = (x: number, y: number) => Number(Math.min(overlap,
      Math.max(0.3, Math.min(Math.max(0.5, x) - 0.1, Math.max(0.5, y) - 0.1))).toFixed(2));
    start = Number((start + a.min - cut(a.max, b.max)).toFixed(3));
    latest = Number((latest + a.max - cut(a.min, b.min)).toFixed(3));
  }
  const end = Number((latest + spans[at]!.max).toFixed(3));
  const hit = cues.find(c => c.startSec < end && c.endSec > start);
  if (!hit) return null;
  const word = forbidden.find(w => hit.text.includes(w));
  return "独立分集字幕 " + hit.startSec + "–" + hit.endSec + " 秒含禁止提前披露的「" + word +
    "」，" + (latest !== start || !Number.isFinite(end) || spans[at]!.min !== spans[at]!.max
      ? "配音可能延长画面，无法排除与本镜重叠，请核对配音裁点及字幕。" : "与本镜重叠，请先复核。");
}
