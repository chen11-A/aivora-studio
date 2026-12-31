import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { overlayTimelineBasis } from "../overlay/domain";
import { compileTimeline, replaceWindow, type TimelineClip, type TimelineDocument } from "../timeline";
import type { Snapshot } from "./contracts";
import { sampleScope } from "./cloud-samples";

let folder: string;
const file = (id: string) => join(folder, id);
const sha = (id: string) => createHash("sha256").update(id).digest("hex");
const step = 8000, second = 30*step;
const sources = ["left", "base", "patch", "right", "ink", "dub"];
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "aivora-sample-review-"));
  for (const id of sources) await writeFile(file(id), id);
});
afterEach(async () => { await rm(folder, { recursive:true, force:true }); });

function fixture(end = 30, start = 10) {
  const assets = sources.map(id => ({
    id, name:id, kind:id === "ink" ? "image" : id === "dub" ? "audio" : "video",
    durationTick:second, sha256:sha(id), byteLength:id.length, relativePath:id,
  }));
  const shots = ["left","base","right"].map(id => ({ id, title:id, sceneId:"scene", beatIds:[id] }));
  const takes = sources.slice(0,4).map(id => ({
    id, assetId:id, shotId:id === "patch" ? "base" : id, sourceInTick:0, sourceOutTick:second,
    proposalId:"p", outlineId:"o", scriptRevision:"r", referenceCandidateIds:[],
  }));
  const original: TimelineDocument = {
    version:1, width:640, height:360, frameRate:{num:30,den:1},
    tracks:[{ id:"v", kind:"video", clips:shots.map(({id},i) => ({
      id, assetId:id, shotId:id, takeId:id, sourceInTick:0, sourceOutTick:second, timelineStartTick:i*second,
    })) }],
  };
  const timeline = replaceWindow(original, takes[1]!, takes[2]!, assets, {
    clipId:"base", priorTakeId:"base", priorSha256:sha("base"), takeSha256:sha("patch"),
    targetStart:start, targetEnd:end, sourceStart:0, usableStart:0, usableEnd:30,
    sourceApproved:true, contact:"none", anchors:[],
  });
  return {
    project:{id:"project"}, episodes:[{id:"e"}], scenes:[{id:"scene", episodeId:"e"}], revision:167, assets, timeline,
    film:{
      scriptRevision:"r", adoptedProposalId:"p", proposals:[{id:"p", scriptRevision:"r", outlineId:"o", shots}],
      outline:{id:"o", scriptRevision:"r", beats:shots.map(({id}) => ({id, text:id === "base" ? "抽出信纸" : "灯下"}))},
    },
    production:{activeEpisodeId:"e", takes, episodeOverlays:[], subtitleDocuments:[],
      takeSelections:shots.map(({id}) => ({shotId:id, takeId:id === "base" ? "patch" : id, locked:false}))},
  } as unknown as Snapshot;
}

function addLayer(s: Snapshot) {
  s.production.episodeOverlays.push({
    episodeId:"e", timelineBasis:overlayTimelineBasis(compileTimeline(s.timeline)),
    document:{version:1, clips:[{
      id:"ink", assetId:"ink", kind:"still", sha256:sha("ink"), sourceInTick:0, sourceOutTick:0,
      timelineStartTick:35*step, timelineEndTick:55*step, width:1, height:1,
      keyframes:[{frameOffset:0,x:0,y:0,opacity:1}],
    }]},
  });
}
function changeClip(s: Snapshot, index: number, fields: Partial<TimelineClip>) {
  const clips = s.timeline.tracks[0]!.clips as TimelineClip[];
  clips[index] = {...clips[index]!, ...fields};
}
const review = (s: Snapshot) => sampleScope(s, ["base"], file);

it("shows every adopted piece, seam and intersecting V2 range in order, including a retained native clock", async () => {
  const s = fixture();
  addLayer(s);
  const lines = await review(s);
  expect(lines).toHaveLength(4);
  expect(lines[0]).not.toContain("V2");
  expect(lines[1]).toContain("核剪点 29→30");
  expect(lines[1]).toContain("覆盖主帧 [35,40)");
  expect(lines[2]).toContain("核剪点 39→40");
  expect(lines[2]).toContain("覆盖主帧 [40,55)");
  expect(lines[2]).toContain("保声 " + sha("base").slice(0,12));
  expect(lines[3]).toContain("核剪点 59→60");
  expect(lines.every(line => /段摘要 [0-9a-f]{64}$/.test(line))).toBe(true);
  expect(await review(s)).toEqual(lines);
  s.production.episodeOverlays[0]!.document.clips[0]!.keyframes[0]!.opacity = .5;
  expect(await review(s)).not.toEqual(lines);
});

it("binds a middle-only source and trims even when the first and last take IDs are identical", async () => {
  const s = fixture(20);
  const lines = await review(s);
  expect(lines).toHaveLength(5);
  expect(lines[2]).toContain("候选 patch");
  const lock = s.timeline.tracks[0]!.clips[2]!.lockedSource!;
  changeClip(s,2,{sourceInTick:step, sourceOutTick:11*step, lockedSource:{...lock,pictureInTick:step}});
  expect(await review(s)).not.toEqual(lines);
  await writeFile(file("patch"),"other");
  await expect(review(s)).rejects.toThrow(/内容已变化/);
});

it.each(["left","patch","right","ink","base","dub"])("re-reads %s on re-approval, including locked sound and overlays", async id => {
  const s = fixture(30,0);
  // The base asset now supplies only the original audio.
  expect(s.timeline.tracks[0]!.clips.some(c=>c.assetId==="base")).toBe(false);
  s.timeline = {...s.timeline, audioMode:"mixed", tracks:[
    {...s.timeline.tracks[0]!, clips:s.timeline.tracks[0]!.clips.map(c=>({...c,audio:{participation:"native-mix"}}))},
    {id:"a", kind:"audio", clips:[{id:"dub", assetId:"dub", audioRole:"ambience", sourceInTick:0, sourceOutTick:second, timelineStartTick:second}]},
  ]};
  addLayer(s);
  await review(s);
  await writeFile(file(id),"X".repeat(id.length));
  await expect(review(s)).rejects.toThrow(/内容已变化/);
});

it.each(["staleReason","shotId","scriptRevision","proposalId","outlineId","assetId"] as const)(
  "rejects an invalid middle %s even if both endpoints pass",async key=>{
    const s = fixture(20);
    s.production.takes[2]![key] = "other";
    await expect(review(s)).rejects.toThrow(/归属|登记/);
  },
);

it("rejects changed registration, missing media, cross-episode selection and absent adopted clips", async () => {
  const s = fixture(20);
  s.production.takes[2]!.sourceOutTick = 9*step;
  await expect(review(s)).rejects.toThrow(/登记窗/);
  const other = fixture();
  other.scenes[0]!.episodeId = "other";
  await expect(review(other)).rejects.toThrow(/动态样片/);
  const gone = fixture();
  gone.production.takeSelections[1]!.takeId = "unused";
  await expect(review(gone)).rejects.toThrow(/动态样片/);
  await rm(file("right"));
  await expect(review(fixture())).rejects.toThrow(/无法读取/);
});

it("rejects a detached origin, a broken sound clock or a stale V2 basis", async () => {
  const a = fixture();
  changeClip(a,2,{originClipId:"other"});
  await expect(review(a)).rejects.toThrow(/不连续/);
  const b = fixture();
  const lock = b.timeline.tracks[0]!.clips[2]!.lockedSource!;
  changeClip(b,2,{lockedSource:{...lock,firstSample:lock.firstSample+1}});
  await expect(review(b)).rejects.toThrow(/保声时钟/);
  const c = fixture();
  addLayer(c);
  c.production.episodeOverlays[0]!.timelineBasis = "old";
  await expect(review(c)).rejects.toThrow(/重新绑定/);
});

it("rejects picture overlap within a retained sound clock and mixed frames at an internal transition",async () => {
  const s = fixture();
  const left = s.timeline.tracks[0]!.clips[1]!, right = s.timeline.tracks[0]!.clips[2]!;
  changeClip(s,1,{assetId:"patch",takeId:"patch"});
  await expect(review(s)).rejects.toThrow(/倒退或重叠/);
  changeClip(s,1,left);
  changeClip(s,2,{sourceInTick:2*step,sourceOutTick:22*step,
    lockedSource:{...right.lockedSource!,pictureInTick:2*step},
    transitionIn:{kind:"dissolve",frames:2,leftClipId:left.id}});
  await expect(review(s)).rejects.toThrow(/叠化/);
});

it("rejects both an unknown retained source and a missing middle placement",async () => {
  const s = fixture(20);
  s.production.takes[1]!.staleReason = "旧稿";
  await expect(review(s)).rejects.toThrow(/已失效|失效记录/);
  const bad = fixture(20);
  changeClip(bad,2,{shotId:"other"});
  await expect(review(bad)).rejects.toThrow(/动态样片|不连续/);
});

it("distinguishes a continuous split from an unproven skip hidden by an uninterrupted audio lock",async () => {
  const s = fixture(20);
  const lock = s.timeline.tracks[0]!.clips[2]!.lockedSource!;
  changeClip(s,1,{assetId:"patch",takeId:"patch"});
  changeClip(s,2,{sourceInTick:10*step,sourceOutTick:20*step,lockedSource:{...lock,pictureInTick:10*step}});
  expect(await review(s)).toHaveLength(5);
  changeClip(s,2,{sourceInTick:11*step,sourceOutTick:21*step,lockedSource:{...lock,pictureInTick:11*step}});
  await expect(review(s)).rejects.toThrow(/跳过了画面/);
});

it("rejects dispersed or reordered shots, freezes and arbitrary speed changes", async () => {
  const s = fixture();
  const clips = s.timeline.tracks[0]!.clips as TimelineClip[];
  const prev = [...clips];
  clips[0] = {...prev[3]!,timelineStartTick:0};
  clips[3] = {...prev[0]!,timelineStartTick:2*second};
  await expect(review(s)).rejects.toThrow(/直接相接/);
  const mixed = fixture();
  changeClip(mixed,2,{timelineStartTick:42*step});
  await expect(review(mixed)).rejects.toThrow(/无缝连接/);
  const speed = fixture();
  speed.timeline = {...speed.timeline,audioMode:"tracks"};
  changeClip(speed,0,{sourceOutTick:15*step,retime:{kind:"speed",num:1,den:2}});
  await expect(review(speed)).rejects.toThrow(/原速/);
  changeClip(speed,0,{retime:{kind:"hold",outputFrames:30}});
  await expect(review(speed)).rejects.toThrow(/原速/);
});

it("does not impose a sample requirement on an unrelated low-risk request", async () => {
  const s = fixture();
  expect(await sampleScope(s,["left"],()=>{throw Error("unexpected file read")})).toEqual([]);
});
