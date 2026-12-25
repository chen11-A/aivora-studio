import { resolvePreviewVisualTake } from "./media-selection";
import type { ProjectWorkspace, Shot, ShotActionSfx, ShotOverlayCard, Take } from "./types/domain";

type TimedEvent = ShotActionSfx | ShotOverlayCard;

export function makeTimedVisualReview(shot: Shot, take: Take, event: TimedEvent) {
  const content = { ...event };
  delete content.visualReview;
  return { takeId: take.id, mediaSha256: take.mediaSha256, snapshot: JSON.stringify({ content, trimInSec: shot.trimInSec, trimOutSec: shot.trimOutSec, durationSec: shot.durationSec, playbackRate: shot.playbackRate ?? 1 }) };
}

export function isTimedVisualReviewCurrent(shot: Shot, take: Take, event: TimedEvent): boolean {
  const expected = makeTimedVisualReview(shot, take, event);
  return Boolean(expected.mediaSha256 && event.visualReview && event.visualReview.takeId === expected.takeId && event.visualReview.mediaSha256 === expected.mediaSha256 && event.visualReview.snapshot === expected.snapshot);
}

export function pendingTimedVisualReviews(workspace: ProjectWorkspace, episodeId: string): string[] {
  const pending: string[] = [];
  for (const shot of workspace.shots.filter((item) => item.episodeId === episodeId)) {
    const take = resolvePreviewVisualTake(shot, workspace.takes);
    if (!take || take.kind !== "video") continue;
    for (const cue of shot.actionSfxCues ?? []) {
      if (!isTimedVisualReviewCurrent(shot, take, cue)) pending.push(`「${shot.title}」动作音效 ${cue.kind}（${cue.offsetSec}s）`);
    }
    if (shot.overlayCard && !isTimedVisualReviewCurrent(shot, take, shot.overlayCard)) pending.push(`「${shot.title}」画面包装（${shot.overlayCard.startSec}s）`);
  }
  return pending;
}
