import { describe, expect, it } from "vitest";
import { bandBytes, bandHeight, bandWidth, measureLetterBand } from "./letter-motion-edge";
import { measureMainPull } from "./letter-main-pull";

const still=(n:number,x:number)=>Array<number>(n).fill(x);
const drift=[...still(8,224),...still(4,223),...still(4,222),...still(4,221),
  ...still(4,220),...still(4,219),...still(4,218)];
const pull=[216,213,209,203,195,186,176,166,156,146,136,126,116,106,98,92,88,85,83];
const tail=still(10,82);
const sample=[...drift,...pull,...tail];

function band(xs:number[]) {
  const raw=new Uint8Array(bandBytes*xs.length).fill(20);
  xs.forEach((x,i)=>{
    for(let y=0;y<bandHeight;y++){
      const start=bandBytes*i+y*bandWidth;
      raw.fill(200,start+x,start+bandWidth);
    }
  });
  return raw;
}

describe("Supplementary main pull for ambiguous paper-edge departures",()=>{
  it.each([[24,0],[30,11]])("preserves earlier drift and reports the sustained motion at %i fps", (fps,shift)=>{
    const raw=band([...still(shift,224),...sample]);
    expect(measureLetterBand(raw,fps).status).toBe("unknown");
    expect(measureMainPull(raw,fps)).toEqual({
      status:"measured",from:224,to:82,driftPx:6,earlyFrame:16+shift,
      start:32+shift,stable:50+shift,startRange:[32+shift,32+shift],stableRange:[49+shift,50+shift],
      holdFrames:11,
    });
    expect(measureLetterBand(raw,fps).status).toBe("unknown");
  });

  it("does not offer a second clock on a well-defined pull",()=>{
    const raw=band([...still(12,218),...pull,...tail]);
    expect(measureLetterBand(raw,24).status).toBe("measured");
    expect(measureMainPull(raw,24).status).toBe("unknown");
  });

  it.each([
    ["truncated tail",sample.slice(0,-9)],
    ["insufficient head",sample.slice(15)],
    ["rollback",[...drift,216,212,207,216,...pull,...tail]],
    ["two pulls",[...drift,...pull.slice(0,6),...still(8,186),...pull.slice(6),...tail]],
    ["interrupted pull",[...drift,...pull.slice(0,8),166,166,...pull.slice(8),...tail]],
    ["jump cut",[...drift,...pull.slice(0,5),...pull.slice(13),...tail]],
    ["early tug",[...still(16,224),...still(16,218),...pull,...tail]],
    ["large early displacement",[...drift,...Array.from({length:14},(_,i)=>217-i),...pull.slice(4),...tail]],
    ["no movement",still(60,218)],
    ["rightward",sample.map(x=>270-x)],
  ] as const)("rejects %s",(_reason,xs)=>{
    expect(measureMainPull(band([...xs]),24).status).toBe("unknown");
  });

  it("rejects disagreement between luma bands, intermittent occlusion and invalid input",()=>{
    const dim=band(sample);
    for(let y=0;y<bandHeight;y++) {
      const row=36*bandBytes+y*bandWidth;
      dim.fill(120,row+120,row+140);
    }
    expect(measureMainPull(dim,24).status).toBe("unknown");
    const obscured=band(sample);
    obscured.fill(0,38*bandBytes,38*bandBytes+Math.ceil(bandHeight/4)*bandWidth);
    expect(measureMainPull(obscured,24).status).toBe("unknown");
    expect(measureMainPull(obscured.subarray(1),24).status).toBe("unknown");
    expect(measureMainPull(band(sample),Number.NaN).status).toBe("unknown");
  });
});
