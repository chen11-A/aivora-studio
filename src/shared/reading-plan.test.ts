import { expect, it } from "vitest";
import { framesToRead, readingTarget, inkTextIssue, missingReading, quotedReading } from "./reading-plan";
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
it("按原文九字向上取整，观众必读缺原文时先复核", () => {
  const bare = shot("那年约定还记得吗青");
  expect(framesToRead(readingTarget(quotedReading(bare)))).toBe(56);
  const plan = (cue: string) => ({ performanceSheet: { keepConstraints: [cue] } } as Shot);
  expect(missingReading(plan("本镜必须交代：观众现在必须读清落款"))).toBeTruthy();
  expect(missingReading(plan("可延后：读清落款"))).toBeNull();
  expect(missingReading(plan("本镜必须交代：无需读清落款"))).toBeNull();
  expect(quotedReading(plan("本镜必须交代：读清落款「小青」"))).toBe("小青");
});
