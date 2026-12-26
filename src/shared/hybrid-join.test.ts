import { describe, expect, it } from "vitest";
import { joinClock, joinDelta, joinSamples, soundLevels } from "./hybrid-join";

describe("local hybrid cut diagnostics", () => {
  it("keeps dip length intact but shortens a dissolve only by the actual overlap", () => {
    const dip = joinClock(2, 1.5, "dip_to_black", .6);
    expect(dip).toMatchObject({beforeSec: 1.7, afterSec: 2.3, durationSec: 3.5});
    const dissolve = joinClock(2, 1.5, "dissolve", .6, .4);
    expect(dissolve).toMatchObject({durationSec: 3.1, centerSec: 1.8});
    const times = joinSamples(dissolve,93);
    expect(times[1]! / 30).toBeLessThan(1.6);
    expect(times[2]! / 30).toBeGreaterThan(2);
    expect(joinSamples(dissolve,60)).toEqual([]);
  });
  it("separates a local warm patch from an unchanged region", () => {
    const a = new Uint8Array(27), b = a.slice();
    b[12] = 150;
    expect(joinDelta(a,b,3,3,4)).toMatchObject({redBlue:150,changed:100});
    expect(joinDelta(a,b,3,3,0)?.changed).toBe(0);
    expect(joinDelta(a,b,3,3,-1)?.changed).toBe(11);
  });
  it("reports a sharp change exactly 16 preview frames after silence", () => {
    const pcm = new Int16Array(400*18);
    pcm.fill(16384,400*16,400*17);
    const levels = soundLevels(pcm);
    expect(levels[15]).toBe(-90);
    expect(levels[16]).toBe(-6);
    expect(levels[17]).toBe(-90);
  });
});
