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
it("17–24 秒切片保留重复句和跨入跨出字幕，恰在 24 秒开始的不进入", () => {
  const local = clipSubtitles([
    { start: 16.9, end: 17.2, text: "等等" },
    { start: 23.9, end: 24.1, text: "等等" },
    { start: 24, end: 26, text: "下一句" },
  ], 17, 7, 26);
  expect(local.cueCount).toBe(2);
  expect(local.srt).toContain("00:00:00,000 --> 00:00:00,200");
  expect(local.srt).toContain("00:00:06,900 --> 00:00:07,000");
  expect(local.srt).not.toContain("下一句");
});
