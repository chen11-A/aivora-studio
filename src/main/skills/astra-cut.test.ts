import { describe, expect, it } from "vitest";
import type { Shot } from "../../shared/types/domain";
import { frameBoundary } from "../media/frame-clock";
import { planAstraCut } from "./astra-cut";

const shot = { durationSec: 4, trimInSec: 1, trimOutSec: 5, playbackRate: 1 } as Shot;

describe("directional edits", () => {
  it("preserves the other boundary and keeps source and output clocks distinct", () => {
    expect(planAstraCut("按原片 25 帧/秒，仅去尾 15 帧", shot)?.tool)
      .toEqual({ kind: "preview_cut", trimInSec: 1, trimOutSec: 4.4 });
    expect(planAstraCut("成片仅去尾 15 帧", shot)?.tool)
      .toEqual({ kind: "preview_cut", trimInSec: 1, trimOutSec: 4.5 });
    expect(planAstraCut("原片25fps 去头15帧", shot)?.tool)
      .toEqual({ kind: "preview_cut", trimInSec: 1.6, trimOutSec: 5 });
    expect(planAstraCut("成片去头15帧", { ...shot, playbackRate: 2 })?.tool.trimInSec).toBe(2);
    expect(planAstraCut("只剪尾部0.2秒", shot)?.tool.trimOutSec).toBe(4.8);
  });
  it("rejects off-grid endpoints even for an explicit source interval", () => {
    expect(() => planAstraCut("保留1.126至2.127秒", shot)).toThrow("百分之一秒");
    expect(planAstraCut("保留1.12至2.13秒", shot)?.tool.trimOutSec).toBe(2.13);
  });
  it("does not guess an unspecified basis, direction or off-grid window", () => {
    for (const text of ["仅去尾15帧", "剪短0.2秒", "只去头去尾各半秒", "原片24fps去尾1帧"])
      expect(() => planAstraCut(text, shot)).toThrow();
    expect(frameBoundary(60 / 24, 24)).toBe(60);
    expect(frameBoundary(63 / 24, 24)).toBe(63);
    expect(() => frameBoundary(2.61, 24)).toThrow();
  });
});
