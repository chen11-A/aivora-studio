import { expect, it } from "vitest";
import { attemptIssue, authorizedAttempts, checkAttemptFrames, reusableAttempts } from "./attempt-review";
import { reviewContext } from "./candidate-review-context";
import type { ActionAttempt } from "./types/candidate-video-review";
import type { Shot, Take } from "./types/domain";

const shot = { id:"s", episodeId:"e", durationSec:4, visualPrompt:"抽出一半" } as Shot;
const a: ActionAttempt = { id:"a", action:"抽信", start:1, contact:1.1, motion:1.2, end:1.4,
  outcome:"滑脱", pauseChoice:"待比较", note:"纸角松开" };
const b: ActionAttempt = { ...a, id:"b", pauseFrom:1.5, start:1.8, contact:2, motion:2.1, end:3.5,
  outcome:"完成", note:"压边稳定，重新夹住并平抽" };
const take = { id:"t", kind:"video", shotId:"s", mediaPath:"assets/t.mp4", durationSec:4, mediaSha256:"a".repeat(64) } as Take;
const { stamp } = reviewContext({projectId:"p", shot, take});
function record(rows:ActionAttempt[], blocked:boolean):Take {
  return {...take, candidateReview:{ revision:7, projectId:"p", takeId:"t", shotId:"s", episodeId:"e",
    mediaSha256:take.mediaSha256!, blocked, verdict:{stamp, marks:[blocked ? "fail" : "pass"], attempts:rows,
      note:"实见", screening:"", checkedAt:"2026-01-01T00:00:00Z"} }};
}

it("never borrows a contact from another attempt or treats an occluded interval as observed", () => {
  expect(attemptIssue(shot,[a,b],false,4)).toBeUndefined();
  expect(() => checkAttemptFrames([{...b,contact:2.001,motion:2.020}],24,96)).toThrow("两帧");
  expect(() => checkAttemptFrames([b],24,96)).not.toThrow();
  expect(attemptIssue(shot,[a,{...b,contact:1.1}],false,4)).toBeTruthy();
  expect(attemptIssue(shot,[a,{...b,pauseFrom:1.3}],false,4)).toBeTruthy();
  expect(attemptIssue(shot,[a,b],true,4,[{at:2.2, dimension:"动作", finding:"未知", voice:"未判定", detail:"挡住"}])).toBeTruthy();
  expect(reusableAttempts("p",shot,record([a,b],false))).toEqual([b]);
});

it("requires a real observation for a new hand-object pass, without promoting a point to a continuous action", () => {
  const prop = {...shot, performanceSheet:{profile:"hand_object_contact"}} as Shot;
  expect(attemptIssue(prop,[],false,4)).toBeTruthy();
  expect(attemptIssue(prop,[],true,4)).toBeUndefined();
  expect(attemptIssue(prop,[],false,4,[{at:2, dimension:"动作",finding:"相符",voice:"未判定",detail:"夹住"}])).toBeUndefined();
  expect(attemptIssue(prop,[a],false,4)).toBeTruthy();
});

it("keeps the full take blocked and revokes the separate excerpt on revision, trim or project change", () => {
  const scoped = {...b,localUse:{from:1.5,to:3.8}};
  const t = record([a,scoped],true);
  expect(authorizedAttempts("p",shot,t)).toEqual([scoped]);
  expect(reusableAttempts("p",shot,t)).toEqual([]);
  expect(authorizedAttempts("p",shot,record([a,b],true))).toEqual([]);
  expect(authorizedAttempts("p",{...shot,trimInSec:1.9},t)).toEqual([]);
  expect(authorizedAttempts("elsewhere",shot,t)).toEqual([]);
  expect(authorizedAttempts("p",shot,{...t,rejected:true})).toEqual([]);
  expect(authorizedAttempts("p",shot,{...t,inkProtection:null})).toEqual([]);
  expect(authorizedAttempts("p",shot,record([{...b,localUse:{from:0,to:4}}],true))).toEqual([]);
});
