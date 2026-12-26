import { expect, it } from "vitest";
import type { ActionAttempt, ReviewObservation } from "./types/candidate-video-review";
import { repairOrder } from "./repair-triage";

const good: ActionAttempt = { id:"b", action:"抽出", start:2, contact:2.1, motion:2.3, end:3.7,
  pauseChoice:"待比较", pauseFrom:1.8, outcome:"完成", note:"重夹后抽出半张" };
const slip: ActionAttempt = { id:"a", action:"抽出", start:1, contact:1.1, motion:1.2, end:1.6,
  pauseChoice:"待比较", outcome:"滑脱", note:"第一次滑手" };
const note = "滑落后重夹成功，落款错字，手指遮住纸角";
const blocked: ReviewObservation = { at:2.2, finding:"未知", dimension:"动作", detail:"遮挡", voice:"未判定" };

it("keeps the recovered action and checks masking before a local lettering repair", () => {
  expect(repairOrder({note,attempts:[slip,good]})).toContain("空回贴");
  expect(repairOrder({note,attempts:[slip,good]})).toContain("手、压页");
  expect(repairOrder({note,attempts:[slip]})).toContain("缺失动作");
  expect(repairOrder({note,attempts:[good],observations:[blocked]})).toContain("2.2 秒");
  expect(repairOrder({note,attempts:[good],observations:[{...blocked,finding:"偏差"}]})).toContain("缺失动作");
  expect(repairOrder({note:"节奏偏慢",attempts:[good]})).toContain("原速同声");
  expect(repairOrder({note:"落款错字"})).toContain("先复看");
});
