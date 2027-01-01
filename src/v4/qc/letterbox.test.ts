import { describe, expect, it } from "vitest";
import { TICKS_PER_SECOND as second } from "../timeline/time";
import { LetterboxCollector } from "./letterbox";

const tick = second / 30;
function sample(collector: LetterboxCollector, i: number, top: number, bottom = top, mean = 94, high = 147) {
  collector.read(`frame:${i}     pts:${i * 5}     pts_time:${i / 6}`);
  collector.read(`lavfi.cropdetect.y1=${top}`);
  collector.read(`lavfi.cropdetect.y2=${99 - bottom}`);
  collector.read(`lavfi.signalstats.YAVG=${mean}`);
  collector.read(`lavfi.signalstats.YHIGH=${high}`);
}

describe("wide horizontal matte changes", () => {
  it("reports missing optional filter data without claiming a clean measurement", () => {
    const collector = new LetterboxCollector(tick, 60);
    collector.read("frame:0    pts:0      pts_time:0");
    collector.read("lavfi.freezedetect.freeze_start=0");
    expect(collector.finish()).toEqual([expect.objectContaining({ code: "letterbox-unavailable", severity: "warning" })]);
  });

  it("records the first changed sample, honours the last sample at EOF and ignores unrelated detector headers", () => {
    const collector = new LetterboxCollector(tick, 50);
    for (let i = 0; i < 6; i++) sample(collector, i, 0);
    collector.read("frame:29    pts:29      pts_time:0.966667");
    collector.read("lavfi.freezedetect.freeze_end=0.966667");
    for (let i = 6; i < 10; i++) sample(collector, i, 10, 11);
    expect(collector.finish()).toEqual([{
      code: "letterbox-change", severity: "warning", message: expect.stringContaining("11%"),
      interval: { startTick: second, endTick: 46 * tick },
    }]);
  });

  it("distinguishes a persistent wider matte from small row fluctuations in the same matte", () => {
    const collector = new LetterboxCollector(tick, 90);
    for (let i = 0; i < 18; i++) sample(collector, i, (i < 6 ? 6 : 12) + (i % 2));
    expect(collector.finish().map(c => c.interval?.startTick)).toEqual([second]);
  });

  it.each([
    { top: 0, bottom: 0, mean: 95, high: 140, reason: "full frame" },
    { top: 13, bottom: 0, mean: 95, high: 140, reason: "dark sky" },
    { top: 12, bottom: 6, mean: 95, high: 140, reason: "asymmetric edges" },
    { top: 10, bottom: 10, mean: 29, high: 64, reason: "dark scene with small highlights" },
    { top: 10, bottom: 10, mean: 41, high: 49, reason: "dim flat scene" },
    { top: 3, bottom: 3, mean: 91, high: 165, reason: "narrow margins" },
  ])("does not warn for $reason", ({ top, bottom, mean, high }) => {
    const collector = new LetterboxCollector(tick, 90);
    for (let i = 0; i < 18; i++) {
      if (i < 6 || i >= 12) sample(collector, i, 0);
      else sample(collector, i, top, bottom, mean, high);
    }
    expect(collector.finish()).toEqual([]);
  });

  it("does not compare through fades, a black frame between samples or an incomplete run", () => {
    const collector = new LetterboxCollector(tick, 120);
    for (let i = 0; i < 6; i++) sample(collector, i, 0);
    sample(collector, 6, 8, 8, 26, 36);
    sample(collector, 7, 0, 0, 16, 16);
    for (let i = 8; i < 14; i++) sample(collector, i, 12);
    collector.read("frame:66    pts:66      pts_time:2.2");
    collector.read("lavfi.black_start=2.2");
    collector.read("frame:67    pts:67      pts_time:2.23333");
    collector.read("lavfi.black_end=2.23333");
    for (let i = 14; i < 21; i++) sample(collector, i, 0);
    for (let i = 21; i < 24; i++) sample(collector, i, 10);
    expect(collector.finish()).toEqual([]);
  });

  it("does not bridge missing samples and caps the number of UI notices", () => {
    const collector = new LetterboxCollector(tick, 5000);
    for (let i = 0; i < 6; i++) sample(collector, i, 0);
    for (let i = 7; i < 607; i++) sample(collector, i, Math.floor((i - 7) / 4) % 2 ? 0 : 10);
    const notices = collector.finish();
    expect(notices[0]?.interval?.startTick).toBe(11 * second / 6);
    expect(notices).toHaveLength(129);
    expect(notices.at(-1)?.message).toContain("另有 21 处");
  });
});
