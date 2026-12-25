import { describe, expect, it } from "vitest";
import { makeTimedVisualReview, pendingTimedVisualReviews } from "./timed-visual-review";
import type { ProjectWorkspace } from "./types/domain";

describe("timed effects depend on the adopted video", () => {
  it("requires independent review after replacing the video or changing event time", () => {
    const shot = { id: "s", title: "门", episodeId: "e", selectedVideoTakeId: "v1", trimInSec: 0, playbackRate: 1,
      actionSfxCues: [{ id: "bell", kind: "impact", offsetSec: 0.4, volumeDb: -8 }],
      overlayCard: { preset: "system_panel", title: "字卡", subtitle: "", accentColor: "#ffffff", startSec: 0.2, durationSec: 2 } };
    const takes = [{ id: "v1", shotId: "s", kind: "video", mediaPath: "v1.mp4", mediaSha256: "one" }, { id: "v2", shotId: "s", kind: "video", mediaPath: "v2.mp4", mediaSha256: "two" }];
    const ws = { shots: [shot], takes } as unknown as ProjectWorkspace;
    expect(pendingTimedVisualReviews(ws, "e")).toHaveLength(2);
    const cue = shot.actionSfxCues[0]!;
    Object.assign(cue, { visualReview: makeTimedVisualReview(ws.shots[0]!, ws.takes[0]!, ws.shots[0]!.actionSfxCues![0]!) });
    Object.assign(shot.overlayCard, { visualReview: makeTimedVisualReview(ws.shots[0]!, ws.takes[0]!, ws.shots[0]!.overlayCard!) });
    expect(pendingTimedVisualReviews(ws, "e")).toHaveLength(0);
    shot.selectedVideoTakeId = "v2";
    expect(pendingTimedVisualReviews(ws, "e")).toHaveLength(2);
    Object.assign(cue, { visualReview: makeTimedVisualReview(ws.shots[0]!, ws.takes[1]!, ws.shots[0]!.actionSfxCues![0]!) });
    expect(pendingTimedVisualReviews(ws, "e")).toHaveLength(1);
    cue.offsetSec = 1.2;
    expect(pendingTimedVisualReviews(ws, "e")).toHaveLength(2);
  });
});
