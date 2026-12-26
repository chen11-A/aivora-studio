import { expect, it } from "vitest";
import { reviewContext } from "./candidate-review-context";
import { rankRetakeWindows, retakeExclusion, retakeJoints, retakeVisibility } from "./retake-ranking";
import type { Shot, Take } from "./types/domain";

const shot = { id:"s", episodeId:"e", durationSec:4, visualPrompt:"夹住再抽出", orderIndex:1 } as Shot;
const base = { id:"original", mediaSha256:"a".repeat(64) } as Take;

it("uses both retained edges, without matching the discarded middle", () => {
  const window = { first:0, actionFirst:3, actionLast:4 };
  const source = new Uint8Array([20,10,12,0,90,255]);
  const result = rankRetakeWindows(new Uint8Array([10,5,5,5,5,90]), source, 1, 2, 4, window);
  expect(result[0]).toEqual({first:2, boundaries:2, difference:0});
  expect(retakeJoints(2,4,2,6)).toEqual([{base:true,frame:1},{base:false,frame:2},
    {base:false,frame:5},{base:true,frame:6}]);
  expect(() => rankRetakeWindows(source, source, 1, 1, 6, window)).toThrow(/全镜/);
});

it("never averages clashing sound points or sacrifices the pinched section", () => {
  const window = { first:0, actionFirst:20, actionLast:60, anchors:[{source:31,target:14}] };
  const ranks = (range = window) => rankRetakeWindows(new Uint8Array(96), new Uint8Array(72), 1, 52, 45, range);
  expect(ranks()).toEqual([{first:18,difference:0,boundaries:1}]);
  expect(() => ranks({...window, anchors:[...window.anchors,{source:41,target:25}]})).toThrow(/无解/);
  expect(() => ranks({...window, actionFirst:10})).toThrow();
});

it("discards stale, rejected and mixed verdict sources without inheriting a pass", () => {
  const take = {id:"b", shotId:"s", kind:"video", mediaPath:"assets/b.mp4", mediaSha256:"b".repeat(64)} as Take;
  const { stamp } = reviewContext({projectId:"p", shot, take});
  const issue = () => retakeExclusion("p", shot, take, base);
  expect(issue()).toMatch(/审片/);
  take.candidateReview = {projectId:"p", episodeId:"e", shotId:"s", takeId:"b", mediaSha256:take.mediaSha256!,
    blocked:false, revision:1, verdict:{stamp, marks:["pass"], checkedAt:"", note:"", screening:""}};
  expect(issue()).toBeNull();
  expect(retakeExclusion("p", {...shot, visualPrompt:"松开"}, take, base)).toMatch(/变化/);
  expect(retakeExclusion("p", shot, {...take, rejected:true}, base)).toMatch(/标废/);
  take.candidateReview.verdict!.marks.push("fail");
  expect(issue()).toMatch(/未通过/);
});

it("flags earlier reveals through a dissolve and actions hidden by a trim", () => {
  const prev = {...shot, id:"prev", orderIndex:0, seamTransitionType:"dissolve" as const};
  const current = {...shot, trimInSec:0.1};
  const warnings = retakeVisibility([prev, current], current,
    {token:"",label:"",fps:24,targetFirst:1,frames:72,length:45}, {first:1,actionFirst:1,actionLast:40});
  expect(warnings.join("")).toMatch(/裁点.*前镜溶解/);
});
