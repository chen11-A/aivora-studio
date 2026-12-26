import { describe, expect, it } from "vitest";
import { findShortExcursions, presentationTimes } from "./short-occlusion-scan";

describe("R41 local temporal hints", () => {
  it("finds an isolated 4×4 patch between nine samples and ignores a permanent hard cut", () => {
    const bytes = 32 * 32 * 3;
    const rgb = Buffer.alloc(96 * bytes, 180);
    for (let n = 61; n <= 63; n++) {
      for (let row = 8; row < 12; row++) {
        const offset = n * bytes + (row * 32 + 12) * 3;
        rgb.fill(12, offset, offset + 12);
      }
    }
    rgb.fill(24, 82 * bytes);
    expect(findShortExcursions(rgb, 96)).toEqual([{ start: 61, end: 63, contrast: 168 }]);
    expect(() => findShortExcursions(rgb.subarray(1), 96)).toThrow();
  });

  it("retains variable presentation times and rejects a missing frame number", () => {
    const lines = [0, 0.04, 0.085].map((t, n) =>
      "[Parsed_showinfo_3 @ 0x1] n: " + n + " pts: " + Math.round(t * 1000) + " pts_time:" + t + " duration: 40");
    const window = { file: "example.mp4", start: 3, end: 6 };
    expect(presentationTimes(lines.join("\n"), window)).toEqual([0, 0.04, 0.085]);
    expect(() => presentationTimes([lines[0], lines[2]].join("\n"), window)).toThrow();
  });
});
