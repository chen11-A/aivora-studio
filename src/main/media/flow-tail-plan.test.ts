import { it, expect } from "vitest";
import { ShotSchema } from "../../shared/types/domain";
import { tailTiming } from "./flow-tail-plan";

function example() {
  const beats = [
    ["0-1.3s","已翻开的书本保持原位"],
    ["1.3-1.7s","书页保持平稳，仅露出一小角"],
    ["1.7-2.1s","拇指与食指夹紧纸角"],
    ["2.1-3.5s","信纸向画左滑出，至3.5秒露出约半张。"],
    ["3.5-4s","停止移动，保持捏住。"],
  ].map(([timeRange, action], i) => ({ order:i + 1,timeRange,action }));
  return ShotSchema.parse({
    id:"shot",episodeId:"episode",sceneId:"scene",orderIndex:3,title:"信纸",
    durationSec:4,trimInSec:0,trimOutSec:4,visualPrompt:"手指捏紧纸角抽出半张信纸。",
    performanceSheet:{sourceMode:"ai",beats},updatedAt:"2026-12-26",
  });
}
it("maps internal timing to a 45-frame tail and keeps the first three beats out", () => {
  const result = tailTiming(example(),3,"left");
  expect(result.lockedBeats).toBe(3);
  expect(result.prompt).not.toMatch(/3\.5秒|已翻开的书本|仅露出一小角/);
  expect(result.prompt).toContain("至2.2秒");
  expect(result.contact).toEqual({distanceCm:4.6,visibleCm:6,paperCm:12});
});
it("rejects a conflicting handoff, a trim or a gap", () => {
  const shot = example();
  expect(() => tailTiming(shot,3,"right")).toThrow(/方向/);
  expect(() => tailTiming({...shot,trimInSec:0.1},3)).toThrow(/裁切/);
  shot.performanceSheet!.beats[3]!.timeRange = "2.3-3.5s";
  expect(() => tailTiming(shot,3)).toThrow(/连续/);
});

