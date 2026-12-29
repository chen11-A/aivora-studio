import { describe, expect, it } from "vitest";
import { checkSeamFrameReview } from "./seam-frame-review";

describe("seam handoff frame review", () => {
  it("rejects unreviewed or changed frames and permits explicitly dropping the rejected target", () => {
    const input = { first: { mediaPath: "first.png", mediaSha256: "one" }, next: { mediaPath: "old.png", mediaSha256: "rejected" }, prompt: "不要悬浮信纸", strategy: "extend_tail" as const, placement: "replace_next" as const };
    expect(checkSeamFrameReview(input)).toMatchObject({ ok: false });
    const review = { firstSha256: "one", targetSha256: null, targetChoice: "none", prompt: input.prompt, strategy: input.strategy, placement: input.placement };
    expect(checkSeamFrameReview({ ...input, review })).toMatchObject({ ok: true, target: null });
    expect(checkSeamFrameReview({ ...input, review: { ...review, firstSha256: "changed" } })).toMatchObject({ ok: false });
    expect(checkSeamFrameReview({ ...input, review: { ...review, targetChoice: "next", targetSha256: "rejected" }, prompt: "不同要求" })).toMatchObject({ ok: false });
    expect(checkSeamFrameReview({ ...input, review: { ...review, targetChoice: "asset:a", targetSha256: "replacement" }, assetTarget: { mediaPath: "new.png", mediaSha256: "replacement" } })).toMatchObject({ ok: true, target: { mediaPath: "new.png" } });
  });
});
