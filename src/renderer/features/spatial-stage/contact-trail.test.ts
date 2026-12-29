import { describe,expect,it } from "vitest";
import type { PageAlignment, PagePoint as Point } from "@shared/spatial-calibration";
import { advanceSight, followPoint, priorMarks, trackReport, trajectoryWarnings, type Sight } from "./contact-trail";
import type { GreyFrame } from "./contact-corners";

const fixture=(pan=0,pull=0,hand=pull):Sight=>({
  real:[[.1+pan,.1],[.9+pan,.1],[.9+pan,.9],[.1+pan,.9]],
  witnesses:[[.55+pan-hand,.55],[.75+pan,.2],[.75+pan,.8]],
  motion:{paper:[.6+pan-pull,.48],spine:[.2+pan,.48]},
});
function texture(dx=0,period=131):GreyFrame {
  const w=68,h=60,light=new Uint8Array(w*h);
  for(let y=0;y<h;y++) for(let x=0;x<w;x++){
    const u=(x-dx+period)%period;
    light[y*w+x]=(u*33+y*11+u*y*33+u*u*13+y*y*19)%251;
  }
  return {w,h,light};
}

describe("book-plane observation across saved moments",()=>{
  it("keeps previous marks only in source and preview order",()=>{
    const start={phase:"夹紧",sourceSec:.8,previewSec:1} as PageAlignment;
    const later={phase:"平移",sourceSec:1.5,previewSec:2} as PageAlignment;
    expect(priorMarks([start,later],"停留",3,2)).toBe(later);
    expect(priorMarks([start,later],"停留",2,2)).toBe(start);
    expect(priorMarks([start,later],"平移",3,.8)).toBeUndefined();
    expect(priorMarks([start,later],"夹紧",3,4)).toBeUndefined();
  });
  it("tracks a distinct patch and refuses repeated lines or lost texture",()=>{
    const p:Point=[.5,.5],a=texture(),b=texture(4);
    expect(followPoint(a,b,p)?.[0]).toBeCloseTo(.5+4/a.w);
    expect(followPoint(texture(0,6),texture(0,6),p)).toBeUndefined();
    const blank=texture();
    blank.light.fill(128);
    expect(advanceSight(a,blank,fixture())).toMatchObject({real:[],witnesses:[]});
    expect(followPoint(a,b,[0,0])).toBeUndefined();
  });
  it("does not match the first grip to the second attempt, or include the exclusive end",()=>{
    const retry={id:"2",action:"抽信",start:1,contact:1.1,motion:1.4,end:2,
      outcome:"完成",pauseFrom:.9,pauseChoice:"保留",note:"纸角跟手移动"} as const;
    const a={phase:"夹紧",sourceSec:1.2,previewSec:1,attempt:{id:"1",revision:1}} as PageAlignment;
    const b={...a,attempt:{id:"2",revision:1}};
    expect(priorMarks([a],"平移",2,1.7,retry)).toBeUndefined();
    expect(priorMarks([b],"平移",2,1.3,retry)).toBeUndefined();
    expect(priorMarks([b],"平移",2,2,retry)).toBeUndefined();
    expect(priorMarks([a,b],"平移",2,1.7,retry)).toBe(b);
  });
  it("subtracts camera translation before estimating extraction or slip",()=>{
    const pan=trackReport(fixture(),fixture(.05),1);
    expect(pan?.pageDrift).toBeCloseTo(.05);
    expect(pan?.reveal).toBeCloseTo(0);
    expect(trajectoryWarnings(fixture(),[fixture(.05)],1).join("")).toContain("未观察");
    const moved=trackReport(fixture(),fixture(.05,.12),1);
    expect(moved?.reveal).toBeCloseTo(.12);
    expect(moved?.slip).toBeCloseTo(0);
    expect(moved?.hand?.[0]).toBeCloseTo(-.12);
    expect(trajectoryWarnings(fixture(),[fixture(0,.12,0),fixture(0,.02)],1).join("")).toMatch(/滑脱.*回退/);
  });
  it("does not replace a hidden edge with the screen boundary or infer missing marks",()=>{
    const end=fixture(0,.1);
    end.witnesses[1]=[1,.2];
    expect(trackReport(fixture(),end,1)?.reveal).toBeUndefined();
    const missing={...fixture(),motion:{}};
    expect(trajectoryWarnings(fixture(),[missing],1).join("")).toContain("未知");
    const bent=fixture(0,.1);
    bent.motion!.spine=[.55,.5];
    expect(trackReport(fixture(),bent,1)?.reveal).toBeUndefined();
    expect(trajectoryWarnings(fixture(),[bent],1).join("")).toContain("转面");
  });
});
