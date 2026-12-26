import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { reviewContext } from "../../shared/candidate-review-context";
import { rehearsalScope } from "../../shared/preview-timeline";
import { retakeJoints } from "../../shared/retake-ranking";
import type { RetakeStep } from "../../shared/retake-window";
import type { ActionAttempt } from "../../shared/types/candidate-video-review";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { ProjectStore } from "../storage/project-store";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { consumeRetake, discardTrials, rankRetake, viewRetake } from "./retake-picker";
import { rehearseRetakes } from "./retake-rehearsal";
import { bindRetakeSource } from "./retake-source";
import { checkTrialCues, needsSceneSoundCheck, previewCut } from "./retake-trial-preview";

it("counts only decoded layer coverage after the cut, excluding a delay and padded silence", () => {
  const check = (frame:number, start = 0) => checkTrialCues([{event:"contact",baseFrame:frame}],
    [{from:0,to:1}, {from:2,to:2.75}],start,24,false);
  expect(() => checkTrialCues([{event:"motion",baseFrame:20}],[{from:2,to:4}],0,24,false)).toThrow(/声源覆盖/);
  expect(() => check(24)).not.toThrow();
  expect(() => check(25)).toThrow(/声源覆盖/);
  expect(() => check(49)).not.toThrow();
  expect(() => check(67)).toThrow(/声源覆盖/);
  expect(() => check(73)).toThrow(/声源覆盖/);
  expect(() => check(73,24)).not.toThrow();
});

it("does not claim a locked cue across a J or L cut on either side", () => {
  const shot = {id:"here",episodeId:"e",orderIndex:2} as Shot;
  const prev = {...shot,id:"before",orderIndex:1,audioJcutSec:-.2};
  const next = {...shot,id:"after",orderIndex:3,audioJcutSec:.3};
  for (const shots of [[shot,prev],[next,shot]]) {
    expect(() => checkTrialCues([{event:"motion",baseFrame:12}],[{from:0,to:4}],0,24,
      needsSceneSoundCheck(shot,shots))).toThrow(/整场/);
  }
  expect(needsSceneSoundCheck(shot,[shot,{...prev,episodeId:"other"}])).toBe(false);
  expect(retakeJoints(1,24,25,96,{first:25,last:72})).toEqual([
    {base:false,frame:1},{base:false,frame:24},{base:true,frame:49},
  ]);
});

it("declines a stretched, frozen, unbounded or fully replaced cut", () => {
  const cut = (extra: Partial<Shot>, left = 51 / 24, right = 4) =>
    previewCut({durationSec:4,...extra} as Shot, { fps:24, count:96 }, left, right);
  expect(cut({})).toEqual({ start:0, end:96, duration:4 });
  expect(() => cut({playbackRate:.75})).toThrow(/变速/);
  expect(() => cut({freezeTailSec:1})).toThrow(/定格/);
  expect(() => cut({trimOutSec:3})).toThrow(/裁后/);
  expect(() => cut({},0)).toThrow(/邻帧/);
});

it("previews a matching pair without writes, locks joints and rejects a withdrawn excerpt", async t => {
  const ff = await probeFfmpegStatus();
  if (!ff.ffmpegPath || !ff.ffprobePath) return t.skip("需要 FFmpeg 与 FFprobe");
  const dirPath = mkdtempSync(join(tmpdir(),"retake-trial-"));
  const key = dirPath;
  try {
    const assets = join(dirPath,"assets");
    mkdirSync(assets);
    writeFileSync(join(dirPath,"project.db"),"trial");
    for (const [name, color, tone] of [["base","red",300],["patch","blue",900]] as const) {
      await runMediaBinary(ff.ffmpegPath,["-v","error","-f","lavfi","-i","color=" + color + ":s=96x64:r=24:d=4",
        "-f","lavfi","-i","sine=frequency=" + tone + ":duration=4", "-c:v","libx264","-threads:v","1",
        "-pix_fmt","yuv420p","-c:a","aac",join(assets,name+".mp4")]);
    }
    const media = (name:string, versionNumber:number) => ({ id:name,versionNumber,shotId:"s",kind:"video",durationSec:4,
      mediaPath:"assets/"+name+".mp4",mediaSha256:sha256FileSyncChunked(join(assets,name+".mp4")) }) as Take;
    const shot = { id:"s", selectedVideoTakeId:"base",episodeId:"e", orderIndex:1, dialogue:"", durationSec:4 } as Shot;
    const base = media("base",1), patch = media("patch",2);
    const attempt: ActionAttempt = { id:"a",action:"取纸",start:1,contact:1.1,motion:1.3,end:2.25,
      pauseFrom:.75,pauseChoice:"待比较",outcome:"完成",note:"向左抽出",localUse:{from:.5,to:3.25} };
    patch.candidateReview = { projectId:"p",episodeId:"e",shotId:"s",takeId:"patch",mediaSha256:patch.mediaSha256!,
      revision:3,blocked:true,verdict:{ marks:["fail"],screening:"",note:"后段异常",checkedAt:"",
        stamp:reviewContext({projectId:"p",shot,take:patch}).stamp,attempts:[attempt] } };
    const ws = { dirPath,project:{id:"p"},shots:[shot],takes:[base,patch],episodes:[{id:"e",projectId:"p"}],
      assets:[] } as unknown as ProjectWorkspace;
    const projects = {openProject:() => ws, withProjectDb:() => undefined} as unknown as ProjectStore;
    const source = { takeId:patch.id,sha:patch.mediaSha256!,revision:3,confirmedLocalUse:true as const };
    expect(() => bindRetakeSource(projects,ws,shot,base,{source})).toThrow(/未通过/);
    const step: RetakeStep = { kind:"rehearse",scope:rehearsalScope(ws,"e","s"),sources:[source],
      action:attempt.action,cues:[] };
    const snapshot = JSON.stringify(ws);
    const result = await rehearseRetakes(key,step,projects,ws,shot,base,join(assets,"base.mp4"),51/24,4,()=>{});
    if (!("trials" in result) || !result.trials) throw Error(result.message);
    expect(JSON.stringify(ws)).toBe(snapshot);
    expect(readdirSync(assets).sort()).toEqual(["base.mp4","patch.mp4"]);
    expect(result.trials.clips.map(c => c.style)).toEqual(["保留犹豫","直接成功"]);
    expect(result.trials.sound).toBe("底片原声");
    const first = result.trials.clips[0]!, second = result.trials.clips[1]!;
    expect(first.videoUrl).toMatch(/^data:video\/mp4;base64,/);
    expect(second.videoUrl).toMatch(/^data:video\/mp4;base64,/);
    const {token} = first.choice;
    const commit: RetakeStep = { kind:"commit",window:first.window,token,checkedContinuity:true,watchedTrial:true };
    expect(() => consumeRetake(key,commit,shot)).toThrow(/接点/);
    await expect(viewRetake(key,{kind:"view",token,frame:1})).rejects.toThrow(/接点/);
    await expect(rankRetake(key,{kind:"rank",token,window:first.window},shot,[shot])).rejects.toThrow(/试排/);
    for (const joint of retakeJoints(first.window.first,45,52,96))
      await viewRetake(key,{kind:"view",token,...joint});
    expect(() => consumeRetake(key,{...commit,watchedTrial:false},shot)).toThrow(/播放/);
    expect(() => consumeRetake(key,{...commit,window:{...first.window,first:1}},shot)).toThrow(/窗口/);
    discardTrials(key,[second.choice.token]);
    expect(() => consumeRetake(key,{...commit,token:second.choice.token},shot)).toThrow(/过期/);
    const pending = consumeRetake(key,commit,shot);
    expect(pending.origin?.releasedAttemptId).toBe(attempt.id);
    pending.verify();
    patch.candidateReview.revision++;
    patch.candidateReview.verdict!.attempts = [{...attempt,localUse:undefined}];
    expect(pending.verify).toThrow(/已变/);
  } finally { rmSync(dirPath,{recursive:true,force:true}); }
},90_000);
