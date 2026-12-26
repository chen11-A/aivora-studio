import { expect, it } from "vitest";
import { alignedStarts, retakeWindowIssue } from "./retake-window";

// All examples use 1-based inclusive frames. No media or remote services.
const w = {first: 18, actionFirst: 20, actionLast: 60};
const anchors = [{source:31, target:14}];

it("preserves 51 frames and aligns the hand to a known sound in the remaining 45", () => {
  expect(alignedStarts(72,45,w)).toMatchObject({low:16,high:20});
  expect(alignedStarts(72,45,{...w,anchors})).toMatchObject({low:18,high:18});
  expect(retakeWindowIssue(72,45,{...w,anchors})).toBeNull();
  expect(retakeWindowIssue(72,45,{...w,anchors,first:17})).toBeTruthy();
});

it("rejects incompatible anchors, clipping or time compression", () => {
  expect(retakeWindowIssue(72,45,{...w,anchors:[...anchors,{source:41,target:25}]})).toMatch(/无解/);
  expect(retakeWindowIssue(72,45,{...w,anchors:[...anchors,{source:41,target:24}]})).toBeNull();
  expect(retakeWindowIssue(72,45,{...w,actionFirst:13,actionLast:63})).toMatch(/无解/);
  expect(retakeWindowIssue(72,45,{...w,anchors:[{source:22,target:0}]})).toBeTruthy();
});
