import { expect, it } from "vitest";
import { calibrationIdentity,contactBindingIssue,visibleRetainingEdge,PageAlignmentSchema } from "./spatial-calibration";
import { readingInterval,readingTarget } from "./reading-plan";
import type { Shot } from "./types/domain";

const page=[[0,0],[1,0],[1,1],[0,1]];
const point=PageAlignmentSchema.parse({
  shotId:"s",takeId:"v5",mediaSha256:"1".repeat(64),basis:"a".repeat(64),phase:"夹紧",mirrored:true,
  stage:page,real:page,stageAspect:1.6,previewSec:2.1,sourceSec:50.5/24,preserveThrough:true,gripObserved:true,
  witnesses:[[0.48,0.65],[0.82,0.3],[0.84,0.73]],protectedRect:[[0.02,0.05],[0.3,0.7]],
});
it("底片、机位、夹紧帧与抽向分别复核，画框不作压边",()=>{
  expect(contactBindingIssue(point,51,"left",2.1)).toBeNull();
  expect(contactBindingIssue(point,51,"right",2.1)).toMatch(/抽向/);
  expect(contactBindingIssue(point,50,"left",2.1)).toMatch(/最后一帧/);
  expect(contactBindingIssue(point,51,"left",1.7)).toMatch(/起点/);
  expect(contactBindingIssue({...point,witnesses:[]},51,"left",2.1)).toMatch(/未知/);
  expect(contactBindingIssue({...point,witnesses:[[.48,.65],[1,.3],[1,.73]]},51,"left",2.1)).toMatch(/压页/);
  expect(contactBindingIssue({...point,gripObserved:undefined},51,"left",2.1)).toMatch(/接触/);
  expect(calibrationIdentity({...point,motion:{spine:[.4,.6]}})).not.toEqual(calibrationIdentity(point));
  expect(visibleRetainingEdge(point.witnesses)).toBe(true);
  expect(visibleRetainingEdge([[0.3,0.6],[1,0.1],[1,0.8]])).toBe(false);
  for(const change of [{takeId:"v4"},{basis:"0".repeat(64)},{mediaSha256:"2".repeat(64)},{protectedRect:undefined}])
    expect(calibrationIdentity({...point,...change})).not.toBe(calibrationIdentity(point));
});
it("分段无遮挡不能相加，定格不算，按裁窗与倍速计算",()=>{
  const shot={durationSec:4,trimInSec:0,trimOutSec:4,freezeTailSec:2,playbackRate:1} as Shot;
  const target=readingTarget("小晚，这次，换我等你。爸");
  const ticks="1".repeat(20)+"0".repeat(31)+"1".repeat(45);
  expect(readingInterval(shot,96,target,ticks)).toMatchObject({required:56,clear:45,missing:11});
  expect(readingInterval({...shot,playbackRate:0.5},96,target,ticks)).toMatchObject({required:28,missing:0});
  expect(readingInterval({...shot,trimOutSec:3},96,target,ticks)).toMatchObject({clear:21,missing:35});
});
