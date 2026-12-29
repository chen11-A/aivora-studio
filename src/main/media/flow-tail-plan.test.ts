import { it, expect } from "vitest";
import { ShotSchema, type ProjectWorkspace, type Take } from "../../shared/types/domain";
import { reviewContext } from "../../shared/candidate-review-context";
import { tailSource, tailTiming } from "./flow-tail-plan";

function example() {
  const beats = [
    ["0-1.3s","已翻开的书本保持原位"],
    ["1.3-1.7s","书页保持平稳，仅露出一小角"],
    ["1.7-2.1s","拇指与食指夹紧纸角"],
    ["2.1-3.5s","信纸向画左滑出，至3.5秒露出约半张。"],
    ["3.5-4s","停止移动，保持捏住。"],
  ].map(([timeRange, action], i) => ({ order:i + 1,timeRange,action }));
  return ShotSchema.parse({
    id:"shot",episodeId:"episode",sceneId:"scene",orderIndex:3,title:"信纸",
    durationSec:4,trimInSec:0,trimOutSec:4,visualPrompt:"手指捏紧纸角抽出半张信纸。",
    performanceSheet:{sourceMode:"ai",beats},updatedAt:"2026-12-26",
  });
}
it("maps internal timing to a 45-frame tail and keeps the first three beats out", () => {
  const result = tailTiming(example(),3,"left");
  expect(result.lockedBeats).toBe(3);
  expect(result.prompt).not.toMatch(/3\.5秒|已翻开的书本|仅露出一小角/);
  expect(result.prompt).toContain("至2.2秒");
  expect(result.contact).toEqual({distanceCm:4.6,visibleCm:6,paperCm:12});
});
it("rejects a conflicting handoff, a trim or a gap", () => {
  const shot = example();
  expect(() => tailTiming(shot,3,"right")).toThrow(/方向/);
  expect(() => tailTiming({...shot,trimInSec:0.1},3)).toThrow(/裁切/);
  shot.performanceSheet!.beats[3]!.timeRange = "2.3-3.5s";
  expect(() => tailTiming(shot,3)).toThrow(/连续/);
});

it("原速窗口按回片起帧和 24 帧网格换算停留，适配必须另选",()=>{
  const result=tailTiming(example(),3,"left",{mode:"native",startFrame:1});
  expect(result.prompt).toContain("至1.417秒");
  expect(result.cut).toContain("第 1–45 帧");
  expect(result.cut).toContain("舍去末 26 帧");
  expect(tailTiming(example(),3,"left",{mode:"fit"}).cut).toContain("1.60 倍速");
  expect(()=>tailTiming(example(),3,"left",{mode:"native",startFrame:28})).toThrow(/取窗/);
});
it("仅余45帧不可承诺九字原速可读，改生成长度不放宽",()=>{
  const shot=example();
  shot.visibleTextConstraint="读清「小晚，这次，换我等你。爸」";
  expect(()=>tailTiming(shot,3,"left",{mode:"native",startFrame:0})).toThrow(/差 11 帧/);
  expect(()=>tailTiming(shot,4,"left",{mode:"fit"})).toThrow(/差 11 帧/);
});

it("不带标定摘要也应在取片前拒绝交接帧上的视觉偏差",()=>{
  const shot=example();
  const source={takeId:"v",sourceSha:"a".repeat(64)};
  const take={id:"v",shotId:shot.id,kind:"video",mediaSha256:source.sourceSha,durationSec:4} as Take;
  take.candidateReview={projectId:"p",episodeId:shot.episodeId,shotId:shot.id,takeId:take.id,
    mediaSha256:source.sourceSha,blocked:true,revision:1,verdict:{
      stamp:reviewContext({projectId:"p",shot,take}).stamp,marks:["pass","pass","pass","fail","fail"],
      note:"动作需返修",screening:"",checkedAt:"2026-12-26T00:00:00.000Z",
      observations:[{at:2.11,dimension:"视觉",finding:"偏差",detail:"夹点漂移",voice:"未判定"}],
    }};
  const ws={project:{id:"p"},takes:[take]} as ProjectWorkspace;
  expect(()=>tailSource(ws,shot,source)).toThrow(/保留段.*视觉/);
});
