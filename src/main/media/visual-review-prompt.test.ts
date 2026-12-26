import { expect, it } from "vitest";
import { buildVisionPrompt } from "./visual-review-prompt";

it("独立看图不透露目标、对白、角色和本地告警，保留实际审看区间", () => {
  const left = { isVideo: true, observationOnly: true, trimRangeLabel: "2.12–4.00 秒",
    shotTitle: "抽信", visualPrompt: "信已抽出半张", dialogue: "是爸爸写的", speaker: "小晚", localIssues: ["未抽出"] };
  const note = buildVisionPrompt(left);
  expect(note).toBe(buildVisionPrompt({ ...left, shotTitle: "倒茶", visualPrompt: "杯子空了",
    dialogue: "咖啡呢", speaker: "店员", localIssues: [] }));
  expect(note).toContain("2.12–4.00 秒");
  expect(buildVisionPrompt({ ...left, observationOnly: false })).toContain(left.visualPrompt);
});
