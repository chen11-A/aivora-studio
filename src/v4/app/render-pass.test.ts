import {describe,expect,it} from "vitest";
import {renderedPoints} from "./render-frames";
import {validateRenderOpinion} from "./render-vision";
import {masterTrim} from "../media/render-finish";
import type {VideoRenderSpan} from "../timeline";
import type {TrialWindow} from "./letter-output";

describe("rendered review",()=>{
  const spans=[2250,2460,2610,2790,2940,3090,3180,3270,3330,3420].map((outputStartFrame,i,a)=>({
    outputStartFrame,outputFrames:(a[i+1]??3570)-outputStartFrame,clipId:String(i),
    shotId:String([14,15,16,17,18,19,19,20,20,21][i])})) as VideoRenderSpan[];
  const w={first:2940,total:5400,rate:{num:30,den:1},mapping:{clipId:"4",outputFrames:150,outputStart:99,outputStable:120}} as TrialWindow;
  it("observes rendered movement, not planned source frames, and skips internal take changes",()=>{
    expect(renderedPoints(w,spans).frames).toEqual([2459,2939,2940,2984,3016,3038,3044,3060,3269,3270,3298,3335]);
    expect(()=>renderedPoints({...w,first:2941},spans)).toThrow();
    expect(()=>renderedPoints({...w,total:3335},spans)).toThrow();
  });
  it("rejects imaginary frame IDs, duplicates and false clean reviews",()=>{
    const fact={kind:"fact",text:"纸角抬起",frameIds:["f1"],confidence:.5};
    expect(validateRenderOpinion({outcome:"findings",findings:[fact]},["f1"]).findings).toHaveLength(1);
    for(const frameIds of [["f1","f1"],["f2"]])
      expect(()=>validateRenderOpinion({outcome:"findings",findings:[{...fact,frameIds}]},["f1"])).toThrow();
    expect(()=>validateRenderOpinion({outcome:"no-reportable-findings",findings:[fact]},["f1"])).toThrow();
  });
  it("compensates lookahead, bounds sample count and rejects excessive gain",()=>{
    expect(masterTrim(-18,8640000)).toContain("latency=1,aresample=48000,atrim=end_sample=8640000");
    expect(()=>masterTrim(-29.69,8640000)).toThrow();
    expect(()=>masterTrim(-16,-1)).toThrow();
  });
});
