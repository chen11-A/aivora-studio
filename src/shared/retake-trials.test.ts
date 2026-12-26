import { expect, it } from "vitest";
import { reviewContext } from "./candidate-review-context";
import { checkDerivation, retakeExclusion } from "./retake-ranking";
import { pairedTrials, releasedFrames, sameTrialWindow, trialAttempts, trialBounds } from "./retake-trials";
import type { RetakeChoice, RetakeStyle } from "./retake-window";
import type { ActionAttempt } from "./types/candidate-video-review";
import type { Shot, Take } from "./types/domain";

const shot = { id:"s", episodeId:"e", durationSec:4, orderIndex:1 } as Shot;
const choice: RetakeChoice = { label:"V3", token:"x", frames:72, length:45, fps:24, targetFirst:52, baseFrames:96 };
const completed: ActionAttempt = { id:"try-2", action:"抽信", start:19/24, contact:30/24, motion:49/24,
  end:60/24, outcome:"完成", pauseChoice:"待比较", note:"沿页抽出" };
const pause = { ...completed, pauseFrom:16/24 };
const defaults = { shot, shots:[shot], choice, cues:[], limited:false, attempt:pause, all:[pause] };

it("keeps a lead-in or replaces it with actual later frames of the same performance", () => {
  const keep = trialBounds({ ...defaults, style:"保留犹豫" });
  const direct = trialBounds({ ...defaults, style:"直接成功" });
  expect(keep.visible).toMatchObject({low:16, high:17});
  expect(keep.window).toMatchObject({actionFirst:17, actionLast:60});
  expect(direct.visible).toMatchObject({low:20, high:20});
  expect(direct.window).toMatchObject({actionFirst:20, actionLast:60});
  expect(() => trialBounds({...defaults, style:"直接成功", choice:{ ...choice, frames:63 }})).toThrow(/定格/);
  expect(() => trialBounds({...defaults, style:"直接成功", attempt:{...pause,pauseChoice:"保留"}})).toThrow(/作者/);
});

it("never borrows contact from a slip, including a fragment just before a valid restart", () => {
  const slip: ActionAttempt = { ...completed, id:"try-1", start:0, contact:.15, motion:.2,
    end:18/24, outcome:"滑脱" };
  const input = { ...defaults, attempt:completed, all:[slip,completed] };
  expect(trialBounds({...input,style:"直接成功"}).visible).toMatchObject({low:19,high:20});
  expect(() => trialBounds({...input,style:"直接成功", cues:[{event:"contact",baseFrame:65}]})).toThrow(/另一尝试/);
  expect(() => trialBounds({...input,style:"直接成功",attempt:slip})).toThrow(/独立证明/);
  expect(() => trialBounds({...input,style:"直接成功",attempt:{...completed,motion:completed.contact+.001}}))
    .toThrow(/同帧/);
});

it("enforces both absolute sound anchors, no averaging, no deleting the end to fit", () => {
  const input = { ...defaults, style:"直接成功" as const, attempt:completed, all:[completed] };
  const aligned = trialBounds({...input,cues:[{event:"contact",baseFrame:65},{event:"motion",baseFrame:84}]});
  expect(aligned.visible).toMatchObject({low:18,high:18});
  expect(() => trialBounds({...input,cues:[{event:"contact",baseFrame:65},{event:"motion",baseFrame:85}]}))
    .toThrow(/冲突/);
  expect(() => trialBounds({...input, attempt:{...completed,end:66/24}})).toThrow(/多 2 帧/);
  expect(sameTrialWindow(aligned.window,{...aligned.window,anchors:[{source:31,target:14}]})).toBe(false);
  expect(sameTrialWindow(aligned.window,{...aligned.window,first:1})).toBe(false);
  expect(sameTrialWindow(aligned.window,{...aligned.window})).toBe(true);
});

it("a failed video stays disabled for free selection, only approved whole frames are available to the trial", () => {
  const base = { id:"base", mediaSha256:"a".repeat(64) } as Take;
  const take = { id:"b", shotId:"s", mediaSha256:"b".repeat(64), mediaPath:"assets/b.mp4",
    durationSec:3, kind:"video" } as Take;
  const { stamp } = reviewContext({projectId:"p",shot,take});
  const approved = { ...completed,localUse:{from:16.25/24,to:62.5/24} };
  take.candidateReview = { projectId:"p", episodeId:"e", shotId:"s",takeId:take.id,
    mediaSha256:take.mediaSha256!,revision:1,blocked:true,verdict:{stamp,attempts:[approved],
      marks:["fail"],note:"开头退回",checkedAt:"",screening:""} };
  expect(retakeExclusion("p",shot,take,base)).toMatch(/未通过/);
  expect(trialAttempts("p",shot,take,base).list).toEqual([approved]);
  expect(releasedFrames(approved,choice,true)).toEqual({first:18,last:62});
  const input = { ...defaults, style:"直接成功" as const, attempt:approved, all:[approved], limited:true };
  expect(trialBounds(input).visible).toMatchObject({low:18,high:18});
  expect(() => trialBounds({...input, attempt:{...approved,localUse:{from:17/24,to:61/24}}})).toThrow(/另批/);
  expect(() => trialBounds({...input, attempt:{...approved,localUse:{from:0,to:3}}})).toThrow(/整条/);
  expect(trialAttempts("p",shot,{...take,rejected:true},base).list).toEqual([]);
  expect(trialAttempts("p",shot,{...take,inkProtection:null},base).list).toEqual([]);
  expect(trialAttempts("p",{...shot,trimOutSec:2.6},take,base).list).toEqual([]);
  take.candidateReview.verdict!.attempts = [completed];
  expect(trialAttempts("p",shot,take,base).list).toEqual([]);
});

it("prefers a matched pair over two individually lower differences, without fabricating the missing style", () => {
  const row = (takeId:string,attemptId:string,style:RetakeStyle,difference:number) =>
    ({plan:{takeId,attemptId,style,rank:{difference}}});
  const a = row("a","1","保留犹豫",0);
  const b = row("b","1","直接成功",1);
  const c = row("a","2","直接成功",2);
  const d = row("d","1","保留犹豫",3);
  const e = row("d","1","直接成功",4);
  expect(pairedTrials([a,b,c,d,e])).toEqual([d,e]);
  expect(pairedTrials([a,b,c])).toEqual([a,b]);
  expect(pairedTrials([b,c])).toEqual([b]);
});

it("does not detach a restricted child from its release by a second splice or same-byte reimport", () => {
  const digest = "b".repeat(64);
  const child = {id:"child", kind:"video", providerInfo:"FFmpeg 无损帧级拼接", mediaSha256:digest,
    promptSnapshot:"仅限另批片段"} as Take;
  const alias = {...child, id:"alias", providerInfo:"导入", promptSnapshot:""};
  expect(() => checkDerivation([child],child,digest)).toThrow(/另批/);
  expect(() => checkDerivation([child,alias],alias,digest)).toThrow(/另批/);
  expect(() => checkDerivation([alias],alias,digest)).not.toThrow();
});
