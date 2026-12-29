import { describe,expect,it } from "vitest";
import { playbackFrame,playbackStartSeconds } from "./playback-clock";

describe("master playback clock",()=>{
  const rate={num:30000,den:1001};
  it("ignores initial and late pre-seek presentations at a nonzero rational frame",()=>{
    expect(playbackStartSeconds(0,rate)).toBe(0);
    const t=playbackStartSeconds(225,rate);
    expect(t).toBeGreaterThan(225*1001/30000);
    expect(t).toBeLessThan(226*1001/30000);
    expect(playbackFrame(0,rate,1800,225,false)).toBeNull();
    expect(playbackFrame(0,rate,1800,225,true)).toBeNull();
    expect(playbackFrame(224*1001/30000,rate,1800,225,true)).toBeNull();
    expect(playbackFrame(225*1001/30000,rate,1800,225,true)).toBe(225);
    expect(playbackFrame(227*1001/30000,rate,1800,225,true)).toBe(227);
  });
  it("clamps the exclusive final boundary and requires real media presentation",()=>{
    expect(playbackFrame(1800*1001/30000,rate,1800,null,true)).toBe(1799);
    expect(playbackFrame(NaN,rate,1800,null,true)).toBeNull();
    expect(playbackFrame(0,rate,0,null,true)).toBeNull();
    expect(playbackFrame(0,rate,1800,null,true)).toBe(0);
  });
});
