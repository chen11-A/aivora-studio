import { describe, expect, it } from "vitest";
import { reviewPropContinuity } from "./prop-continuity";
import type { DirectorProposal } from "./types/jobs";

const prop = (holder: string, hand: string) => ({ propName: "玉佩", holder, hand });
const shot = (title: string, incoming?: object, outgoing?: object, changes: object[] = []) => ({
  title,
  ...(incoming ? { continuityIn: { propHolders: [incoming] } } : {}),
  ...(outgoing ? { continuityOut: { propHolders: [outgoing] } } : {}),
  allowedChanges: changes,
});
const review = (...shots: object[]) =>
  reviewPropContinuity({ scenes: [{ title: "同场", shots }] } as DirectorProposal);
const transfer = (fromHolder: string, toHolder: string, fromHand: string, toHand: string) => ({
  kind: "prop_transfer",
  summary: "明确交接",
  storyJustification: "画面交接",
  propName: "玉佩",
  fromHolder,
  toHolder,
  fromHand,
  toHand,
});

describe("prop continuity with evidence", () => {
  it("finds a holder jump across an intervening empty shot and retains source", () => {
    const result = review(
      shot("甲持有", prop("甲", "right"), prop("甲", "right")),
      shot("空镜"),
      shot("乙持有", prop("乙", "left"), prop("乙", "left")),
    );
    expect(result.errors[0]?.code).toBe("UNJUSTIFIED_PROP_HOLDER_JUMP");
    expect(result.errors[0]?.message).toContain("甲持有");
    expect(result.status).toBe("conflict");
  });

  it("rejects wrong transfer parties and wrong hand but allows exact return and deliberate hand change", () => {
    expect(
      review(
        shot("一", prop("甲", "right"), prop("甲", "right")),
        shot("二", prop("乙", "left"), prop("乙", "left"), [transfer("丙", "乙", "right", "left")]),
      ).errors,
    ).not.toHaveLength(0);
    expect(
      review(
        shot("一", prop("乙", "left"), prop("乙", "left")),
        shot("二", prop("乙", "right"), prop("乙", "right")),
      ).errors,
    ).not.toHaveLength(0);
    const legacy = {
      kind: "prop_transfer",
      propName: "玉佩",
      fromHolder: "甲",
      toHolder: "乙",
      summary: "交接",
      storyJustification: "明确交接",
    };
    expect(review(shot("交接", prop("甲", "right"), prop("乙", "left"), [legacy])).errors).toHaveLength(0);
    expect(
      review(shot("交接", prop("甲", "right"), prop("乙", "left"), [{ ...legacy, fromHand: "left" }]))
        .errors,
    ).not.toHaveLength(0);
    expect(
      review(
        shot("换手", prop("甲", "left"), prop("甲", "right"), [
          { ...legacy, fromHolder: "甲", toHolder: "甲" },
        ]),
      ).errors,
    ).not.toHaveLength(0);
    expect(
      review(
        shot("交接", prop("甲", "right"), prop("乙", "left"), [transfer("甲", "乙", "right", "left")]),
        shot("归还", prop("乙", "left"), prop("甲", "left"), [transfer("乙", "甲", "left", "left")]),
        shot("换手", prop("甲", "left"), prop("甲", "right"), [transfer("甲", "甲", "left", "right")]),
      ).errors,
    ).toHaveLength(0);
  });

  it("flags unjustified hand change across shots as UNJUSTIFIED_PROP_HAND_CHANGE", () => {
    const result = review(
      shot("持有", prop("甲", "right"), prop("甲", "right")),
      shot("反打", prop("甲", "left"), prop("甲", "left")),
    );
    expect(result.status).toBe("conflict");
    expect(result.errors[0]?.code).toBe("UNJUSTIFIED_PROP_HAND_CHANGE");
  });

  it("keeps known prop evidence across a scene boundary but marks timeline context unknown", () => {
    const proposal = {
      scenes: [
        { title: "一", shots: [shot("一镜", prop("甲", "right"), prop("甲", "right"))] },
        { title: "二", shots: [shot("二镜", prop("甲", "right"), prop("甲", "right"))] },
      ],
    } as DirectorProposal;
    expect(reviewPropContinuity(proposal).status).toBe("unknown");
    proposal.scenes[1]!.shots = [
      shot("二镜", prop("乙", "left"), prop("乙", "left")),
    ] as DirectorProposal["scenes"][number]["shots"];
    expect(reviewPropContinuity(proposal).errors[0]?.code).toBe("UNJUSTIFIED_PROP_HOLDER_JUMP");
  });

  it("never describes missing, unknown or conflicting narrative knowledge as verified", () => {
    expect(review(shot("空镜")).status).toBe("unknown");
    expect(review(shot("未知", prop("unknown", "unknown"), prop("unknown", "unknown"))).status).toBe(
      "unknown",
    );
    expect(review(shot("谎言：父亲已死")).knowledgeStatus).toBe("not_evaluated");
    expect(review(shot("乙私下得知真相，丙知情未知")).knowledgeStatus).toBe("not_evaluated");
  });
});
