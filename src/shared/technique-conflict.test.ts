import { expect, it } from "vitest";
import { techniqueConflict } from "./technique-conflict";
import { hasTechniqueEvidence, hasTailAction } from "./technique-line";
import type { ShotPerformanceSheet } from "./types/performance-sheet";

it("禁止动作不能作为已发送正向动作的证据", () => {
  const sheet = { technique: { instruction: "向左移动" },
    beats: [{ timeRange: "0–1", action: "向左移动" }] } as ShotPerformanceSheet;
  expect(hasTechniqueEvidence("0–1｜不要向左移动", sheet)).toBe(false);
  expect(hasTechniqueEvidence("0–1｜向左移动", sheet)).toBe(true);
  expect(hasTailAction("0–1秒，不要向左移动", "向左移动")).toBe(false);
  expect(techniqueConflict("向左移动", ["不要向左移动"], "")).toBeTruthy();
  expect(techniqueConflict("向左移动", ["向右移动"], "")).toBeTruthy();
});
