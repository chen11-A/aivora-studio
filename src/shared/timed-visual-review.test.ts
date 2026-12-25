import { describe, expect, it } from "vitest";
import {
  makeTimedVisualReview,
  pendingTimedVisualReviews,
  timedVisualEventKey,
  type TimedVisualReviewStamp,
} from "./timed-visual-review";
import type { ProjectWorkspace } from "./types/domain";

describe("timed effects depend on the adopted video and timing parameters", () => {
  it("requires independent review after replacing the video or changing event time", () => {
    const shot = {
      id: "s",
      title: "门",
      episodeId: "e",
      selectedVideoTakeId: "v1",
      trimInSec: 0,
      trimOutSec: 4,
      durationSec: 4,
      playbackRate: 1,
      actionSfxCues: [{ id: "bell", kind: "impact", offsetSec: 0.4, volumeDb: -8 }],
      overlayCard: {
        preset: "system_panel",
        title: "字卡",
        subtitle: "",
        accentColor: "#ffffff",
        startSec: 0.2,
        durationSec: 2,
      },
    };
    const takes = [
      { id: "v1", shotId: "s", kind: "video", mediaPath: "v1.mp4", mediaSha256: "one" },
      { id: "v2", shotId: "s", kind: "video", mediaPath: "v2.mp4", mediaSha256: "two" },
    ];
    const ws = { shots: [shot], takes } as unknown as ProjectWorkspace;

    expect(pendingTimedVisualReviews(ws, "e")).toHaveLength(2);

    const persisted = new Map<string, TimedVisualReviewStamp>();
    persisted.set(
      timedVisualEventKey("s", ws.shots[0]!.actionSfxCues![0]!),
      makeTimedVisualReview(ws.shots[0]!, ws.takes[0]!, ws.shots[0]!.actionSfxCues![0]!),
    );
    persisted.set(
      timedVisualEventKey("s", ws.shots[0]!.overlayCard!),
      makeTimedVisualReview(ws.shots[0]!, ws.takes[0]!, ws.shots[0]!.overlayCard!),
    );
    expect(pendingTimedVisualReviews(ws, "e", persisted)).toHaveLength(0);

    // Switching selected video take invalidates both reviews
    shot.selectedVideoTakeId = "v2";
    expect(pendingTimedVisualReviews(ws, "e", persisted)).toHaveLength(2);

    // Re-approving only the SFX leaves overlay pending
    persisted.set(
      timedVisualEventKey("s", ws.shots[0]!.actionSfxCues![0]!),
      makeTimedVisualReview(ws.shots[0]!, ws.takes[1]!, ws.shots[0]!.actionSfxCues![0]!),
    );
    expect(pendingTimedVisualReviews(ws, "e", persisted)).toHaveLength(1);

    // Editing cue offset invalidates the re-approved SFX again
    shot.actionSfxCues[0]!.offsetSec = 1.2;
    expect(pendingTimedVisualReviews(ws, "e", persisted)).toHaveLength(2);
  });
});
