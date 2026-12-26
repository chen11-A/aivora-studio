import { expect, it } from "vitest";
import { inkTextIssue, missingReading, quotedReading } from "./reading-plan";
import type { Shot } from "./types/domain";

const shot = (visibleTextConstraint: string) => ({ visibleTextConstraint } as Shot);
it("无引号原文保留标点，同长度异文也拒绝", () => {
  const s = shot("纸面原文：别忘了我。；署名：小青");
  expect(quotedReading(s)).toBe("别忘了我。小青");
  expect(inkTextIssue(s, "别忘了我。\n小青")).toBeNull();
  expect(inkTextIssue(s, "别忘了我。小清")).toBeTruthy();
  expect(inkTextIssue(s, undefined)).toBeTruthy();
});
it("未写明原文的阅读要求不能按零秒通过", () => {
  expect(missingReading(shot("必须读清落款"))).toBeTruthy();
  expect(missingReading(shot("信纸只露一角"))).toBeNull();
  expect(quotedReading(shot("必须读清「甲；乙」"))).toBe("甲；乙");
});
