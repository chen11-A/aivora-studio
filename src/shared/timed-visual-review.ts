import { resolvePreviewVisualTake } from "./media-selection";
import type { ProjectWorkspace, Shot, ShotActionSfx, ShotOverlayCard, Take } from "./types/domain";

export type TimedVisualReviewStamp = {
  takeId: string;
  mediaSha256: string;
  snapshot: string;
};

export type TimedVisualEvent = (ShotActionSfx | ShotOverlayCard) & {
  visualReview?: TimedVisualReviewStamp | null;
};

export type PersistedTimedVisualReviewMap = ReadonlyMap<string, TimedVisualReviewStamp>;

export function timedVisualEventKey(shotId: string, event: ShotActionSfx | ShotOverlayCard): string {
  return "id" in event ? `${shotId}:sfx:${event.id}` : `${shotId}:overlay`;
}

export function makeTimedVisualReview(
  shot: Shot,
  take: Take,
  event: TimedVisualEvent,
): TimedVisualReviewStamp {
  const content: Record<string, unknown> = { ...event };
  delete content.visualReview;
  return {
    takeId: take.id,
    mediaSha256: take.mediaSha256 ?? "",
    snapshot: JSON.stringify({
      content,
      trimInSec: shot.trimInSec,
      trimOutSec: shot.trimOutSec,
      durationSec: shot.durationSec,
      playbackRate: shot.playbackRate ?? 1,
    }),
  };
}

export function isTimedVisualReviewCurrent(
  shot: Shot,
  take: Take,
  event: TimedVisualEvent,
  persistedStamp?: TimedVisualReviewStamp | null,
): boolean {
  const expected = makeTimedVisualReview(shot, take, event);
  const stamp = persistedStamp ?? event.visualReview ?? null;
  return Boolean(
    expected.mediaSha256 &&
      stamp &&
      stamp.takeId === expected.takeId &&
      stamp.mediaSha256 === expected.mediaSha256 &&
      stamp.snapshot === expected.snapshot,
  );
}

export function pendingTimedVisualReviews(
  workspace: ProjectWorkspace,
  episodeId: string,
  persistedByEventKey?: PersistedTimedVisualReviewMap,
  options?: { onlyPreviouslyReviewed?: boolean },
): string[] {
  const pending: string[] = [];
  const onlyPrev = Boolean(options?.onlyPreviouslyReviewed);
  for (const shot of workspace.shots.filter((item) => item.episodeId === episodeId)) {
    const take = resolvePreviewVisualTake(shot, workspace.takes);
    if (!take || take.kind !== "video") continue;
    for (const cue of shot.actionSfxCues ?? []) {
      const event = cue as ShotActionSfx & { visualReview?: TimedVisualReviewStamp | null };
      const key = timedVisualEventKey(shot.id, event);
      const stamp = persistedByEventKey?.get(key) ?? event.visualReview ?? null;
      if (onlyPrev && !stamp) continue;
      if (!isTimedVisualReviewCurrent(shot, take, event, stamp)) {
        pending.push(`「${shot.title}」动作音效 ${event.kind}（${event.offsetSec}s）`);
      }
    }
    if (shot.overlayCard) {
      const card = shot.overlayCard as ShotOverlayCard & {
        visualReview?: TimedVisualReviewStamp | null;
      };
      const key = timedVisualEventKey(shot.id, card);
      const stamp = persistedByEventKey?.get(key) ?? card.visualReview ?? null;
      if (!onlyPrev || stamp) {
        if (!isTimedVisualReviewCurrent(shot, take, card, stamp)) {
          pending.push(`「${shot.title}」画面包装（${card.startSec}s）`);
        }
      }
    }
  }
  return pending;
}
