import { expect, it } from "vitest";
import { clipSubtitles } from "./clip-subtitles";

it("截断跨镜，边界不扩帧，按片头归零", () => {
  const cue = (start: number, end: number) => ({ start, end, text: "字" });
  const result = clipSubtitles([cue(0, 1), cue(0.5, 1.001), cue(1.999, 3), cue(2, 3)], 1, 1, 3);
  expect(result.cueCount).toBe(2);
  expect(result.srt).toContain("00:00:00,000 --> 00:00:00,001");
  expect(result.srt).toContain("00:00:00,999 --> 00:00:01,000");
  expect(clipSubtitles([cue(2, 3)], 1, 2, 2).srt).toBe("");
  expect(() => clipSubtitles([], -1, 2, 3)).toThrow();
});
