import { expect, it } from "vitest";
import { reviewContext } from "./candidate-review-context";
import { observedCalibrationIssue, retainedReviewIssue, scopeIssue } from "./contact-observation";
import { sameCalibrationSlot, type PageAlignment } from "./spatial-calibration";
import type { ActionAttempt } from "./types/candidate-video-review";
import type { ProjectWorkspace, Shot, Take } from "./types/domain";

const shot={id:"s",episodeId:"e",visualPrompt:"纸从书中平抽",durationSec:4} as Shot;
const second:ActionAttempt={id:"b",action:"抽出",start:2,contact:2.1,motion:2.2,end:3.9,
  note:"重新夹紧，跟手平移",outcome:"完成",pauseFrom:1.85,pauseChoice:"保留"};
const first:ActionAttempt={id:"a",action:"抽出",start:1,contact:1.1,motion:1.2,end:1.8,
  note:"只掀起又落回",outcome:"滑脱",pauseChoice:"待比较"};
const mark={shotId:"s",takeId:"t",mediaSha256:"1".repeat(64),phase:"夹紧",sourceSec:2.13,
  attempt:{id:"b",revision:7}} as PageAlignment;
function workspace(last=second) {
  const take={id:"t",shotId:"s",mediaSha256:mark.mediaSha256,kind:"video",durationSec:4,mediaPath:"assets/test.mp4",createdAt:"t"} as Take;
  take.candidateReview={projectId:"p",episodeId:"e",shotId:"s",takeId:"t",mediaSha256:mark.mediaSha256,
    blocked:false,revision:7,verdict:{marks:["pass"],note:"",screening:"",checkedAt:"t",
      stamp:reviewContext({projectId:"p",shot,take}).stamp,attempts:[first,last]}};
  return {project:{id:"p"},takes:[take]} as ProjectWorkspace;
}
it("keeps a documented pause with the new attempt and never binds a failed contact as success",()=>{
  const ws=workspace();
  const slip={...mark,sourceSec:1.13,attempt:{id:"a",revision:7}};
  expect(sameCalibrationSlot(slip,mark)).toBe(false);
  expect(observedCalibrationIssue(ws,shot,slip)).toBeUndefined();
  expect(observedCalibrationIssue(ws,shot,slip,true)).toContain("滑脱");
  expect(observedCalibrationIssue(ws,shot,mark,true)).toBeUndefined();
  expect(scopeIssue(second,"入镜",1.85)).toBeUndefined();
  expect(scopeIssue(second,"夹紧",1.85)).toContain("区间");
  expect(scopeIssue(second,"夹紧",2.2)).toContain("区间");
  expect(scopeIssue(second,"平移",2.2)).toBeUndefined();
  for (const outcome of ["滑脱","未知","未完成"] as const)
    expect(observedCalibrationIssue(workspace({...second,outcome}),shot,mark,true)).toContain(outcome);
});
it("invalidates a superseded review, a different attempt, an occlusion and a changed cut",()=>{
  const ws=workspace();
  expect(observedCalibrationIssue(ws,shot,{...mark,attempt:{id:"b",revision:6}},true)).toContain("复审");
  expect(observedCalibrationIssue(ws,shot,{...mark,attempt:{id:"a",revision:7}},true)).toContain("区间");
  expect(observedCalibrationIssue(ws,{...shot,trimOutSec:3},mark,true)).toContain("过期");
  ws.takes[0]!.candidateReview!.verdict!.observations=[
    {dimension:"动作",at:3,finding:"未知",detail:"纸角被挡",voice:"未判定"},
  ];
  expect(observedCalibrationIssue(ws,shot,mark,true)).toContain("遮挡");
});

it("checks a retained contact even without attempts, while allowing repair of the replacement alone",()=>{
  const ws=workspace();
  const take=ws.takes[0]!, review=take.candidateReview!, v=review.verdict!;
  const cut={...shot,performanceSheet:{beats:["0-2.1s","2.1-3.5s","3.5-4s"].map(timeRange=>({timeRange,action:"核对"}))}} as Shot;
  v.stamp=reviewContext({projectId:"p",shot:cut,take}).stamp;
  review.blocked=true;
  v.marks=["pass","fail","fail"];
  delete v.attempts;
  const bare={...mark,sourceSec:50/24,attempt:undefined};
  v.observations=[{dimension:"动作",at:2.11,finding:"未知",detail:"夹点被挡",voice:"未判定"}];
  expect(observedCalibrationIssue(ws,cut,bare)).toBeUndefined();
  expect(observedCalibrationIssue(ws,cut,bare,true)).toContain("未知");
  expect(retainedReviewIssue("p",cut,take,51)).toContain("保留段");
  v.observations[0]!.at=51/24;
  expect(observedCalibrationIssue(ws,cut,bare,true)).toBeUndefined();
  v.marks[0]="fail";
  expect(observedCalibrationIssue(ws,cut,bare,true)).toContain("未达标节拍");
  expect(retainedReviewIssue("p",{...cut,visualPrompt:"已换稿"},take,51)).toContain("过期");
});
