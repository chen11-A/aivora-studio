import { expect, it } from "vitest";
import { validateProposalContinuity } from "./continuity-validator";
import { reviewPropContinuity } from "./prop-continuity";
import type { AllowedContinuityChange, PropOwnership } from "./types/continuity";
import { DirectorProposalSchema } from "./types/jobs";

const shelf: PropOwnership = { propName: "旧书", holder: "书架", hand: "none" };
const held: PropOwnership = { propName: "旧书", holder: "林晚", hand: "both" };
const take: AllowedContinuityChange = {
  kind: "prop_transfer", propName: "旧书", fromHolder: "书架", fromHand: "none", toHolder: "林晚",
  toHand: "right", summary: "右手取书", storyJustification: "取下旧书。",
};
const support: AllowedContinuityChange = {
  kind: "prop_transfer", propName: "旧书", fromHolder: "林晚", fromHand: "right", toHolder: "林晚",
  toHand: "both", summary: "另一手托书", storyJustification: "取书后翻页。",
};
const walk: AllowedContinuityChange = { kind: "position_change", summary: "走向书架" };
function shot(changes: AllowedContinuityChange[], incoming = [shelf], outgoing = [held]) {
  return { title: "取书", visualPrompt: "取下旧书。", allowedChanges: changes,
    continuityIn: { propHolders: incoming }, continuityOut: { propHolders: outgoing } };
}
const proposal = (...shots: ReturnType<typeof shot>[]) =>
  DirectorProposalSchema.parse({ scenes: [{ title: "店内", shots }] });

it("accepts the two ordered changes within the shot and displays both reasons without inventing a direct handoff", () => {
  const p = proposal(shot([], [shelf], [shelf]), shot([walk, take, support]), shot([], [held], [held]));
  const initial = structuredClone(p);
  const review = reviewPropContinuity(p);
  expect(review.errors).toEqual([]);
  expect(review.evidence[3]?.basis).toBe("取下旧书。 → 取书后翻页。");
  expect(review.status).toBe("unknown"); // The unheld entry is not a verified human hand.
  expect(validateProposalContinuity(p).ok).toBe(true);
  expect(p).toEqual(initial);
});

it("requires unique matching book and holder identities, even for matching names", () => {
  const a = { ...take, propAssetId: "book1", toHolderAssetId: "lin" };
  const b = { ...support, propAssetId: "book1", fromHolderAssetId: "lin", toHolderAssetId: "lin" };
  const incoming = [{ ...shelf, propAssetId: "book1" }];
  const outgoing = [{ ...held, propAssetId: "book1", holderAssetId: "lin" }];
  const valid = (steps: AllowedContinuityChange[]) => validateProposalContinuity(proposal(shot(steps, incoming, outgoing))).ok;
  expect(valid([a, b])).toBe(true);
  expect(valid([a, { ...b, propAssetId: "book2" }])).toBe(false);
  expect(valid([a, { ...b, fromHolderAssetId: "another" }])).toBe(false);
  expect(valid([{ ...a, toHolderAssetId: "another" }, b])).toBe(false);
  expect(valid([a, { ...b, fromHolder: "旁人" }])).toBe(false);
  expect(valid([a, { ...b, toHolderAssetId: undefined }])).toBe(false);
});

it("rejects gaps, duplicates, detours, ambiguous entrances and direct shortcuts through an incomplete pair", () => {
  for (const steps of [
    [support, take], [take], [support], [take, walk, support], [take, take, support],
    [take, { ...support, propName: "新书" }], [{ ...take, toHand: "both" as const }, support],
    [{ ...take, toHolder: "未知" }, { ...support, fromHolder: "未知" }],
    [{ ...take, toHand: "unknown" as const }, { ...support, fromHand: "unknown" as const }],
    [take, { ...support, fromHand: "left" as const }], [{ ...take, fromHand: "left" as const }, support],
    [{ ...take, storyJustification: " " }, support], [take, { ...support, storyJustification: undefined }],
  ]) expect(validateProposalContinuity(proposal(shot(steps))).ok).toBe(false);
  for (const field of ["fromHolder", "toHolder", "fromHand", "toHand"] as const) {
    for (const index of [0, 1]) {
      const steps = [{ ...take }, { ...support }];
      delete steps[index]![field];
      expect(validateProposalContinuity(proposal(shot(steps))).ok).toBe(false);
    }
  }
  expect(validateProposalContinuity(proposal(shot([take, support], [shelf, shelf]))).ok).toBe(false);
  expect(validateProposalContinuity(proposal(shot([take, support], [shelf], [held, held]))).ok).toBe(false);
});

it("does not borrow across a cut or fill in missing endpoints from other shots", () => {
  const before = shot([], [shelf], [shelf]);
  const across = proposal(before, shot([take, support], [held], [held]));
  expect(validateProposalContinuity(across).errors[0]?.code).toBe("UNJUSTIFIED_PROP_HOLDER_JUMP");
  const absent = proposal(before, shot([take, support], [], [held]));
  expect(validateProposalContinuity(absent).ok).toBe(false);
  const split = proposal(shot([take], [shelf], [shelf]), shot([support]));
  expect(validateProposalContinuity(split).ok).toBe(false);
});
