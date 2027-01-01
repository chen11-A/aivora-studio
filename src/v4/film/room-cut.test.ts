import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createProject, openProject, type ProjectCommand } from "../core";
import { compileTimeline, type TimelineDocument } from "../timeline";
import type { Snapshot } from "../app/contracts";
import { exportMp4, importMedia } from "../media";
import { runMedia } from "../media/process";
import { prepareProductionComposition } from "../app/production-composition";
import { roomCutInventory, roomCutWindows, type RoomCutCommand } from "./room-cut";
import { applyRoomCut } from "./room-cut-apply";

const tick = 8000;
const text = ["进门。","转身。","关灯。"];
const shots = text.map((title, id) => ({
  id: "s"+id, title, lines: [], referenceEntityIds: [], beatIds: ["b"+id],
  sceneId: "scene", durationTick: [22,35,30][id]! * tick,
}));
const beats = text.map((t, i) => ({
  id: "b"+i, kind: "action" as const, sceneId: "scene", text:t, sourceStart: 4*i, sourceEnd: 4*i+3,
}));
const episode = { id:"e", title:"本集" };
const scenes = [{ id:"scene", episodeId:"e", title:"室内" }];
const timeline: TimelineDocument = {
  version:1, frameRate:{num:30,den:1}, width:64, height:64, audioMode:"native",
  tracks:[{id:"video", kind:"video", clips:[]}],
};
const makeTakes = (scriptRevision: string,assetId: string) => shots.map((s,i) => ({
  shotId:s.id, id:"t"+i, outlineId:"o", proposalId:"p", scriptRevision,
  assetId, referenceCandidateIds:[], sourceInTick:30*i*tick, sourceOutTick:30*(i+1)*tick,
}));
const command = (sha256="a".repeat(64)):RoomCutCommand => ({
  type:"applyRoomCut", projectId:"project", proposalId:"p", episodeId:"e",
  choices:shots.map((s,i) => ({shotId:s.id,takeId:"t"+i,sha256})),
});
function snapshot():Snapshot {
  return {
    revision:12, canUndo:true, canRedo:false, schemaVersion:1, project:{id:"project",title:"测试",scriptText:text.join("\n")},
    shots, episodes:[episode], scenes, timeline, stage: {} as Snapshot["stage"],
    assets:[{kind:"video",name:"源片",id:"a",sha256:"a".repeat(64),byteLength:12,relativePath:"unused",durationTick:90*tick}],
    film:{
      scriptRevision:"r", scriptSources:[], previousOutlines:[], variants:[], candidates:[], adoptions:[],
      adoptedProposalId:"p", proposals:[{ id:"p",scriptRevision:"r",outlineId:"o",shots }],
      outline:{id:"o", scriptRevision:"r", scenes, entities:[], beats},
    },
    production:{
      takes:makeTakes("r","a"),takeSelections:[], activeEpisodeId:"e", jobs:[], episodeTimelines:[],
      subtitleDocuments:[],episodeOverlays:[],
    },
  };
}

describe("导演计划连续试剪", () => {
  it("缺口两边各自可试剪，不能跨过未拍到的动作或意外拼接另一次尝试", () => {
    const s = snapshot(),cmd=command();
    s.production.takes[1]!.staleReason="内容不符";
    expect(roomCutInventory(s)?.spans).toEqual([{first:0,last:0},{first:2,last:2}]);
    const before=structuredClone(s);
    expect(()=>applyRoomCut(s,{...cmd,choices:[cmd.choices[0]!,cmd.choices[2]!]})).toThrow("越过");
    expect(s).toEqual(before);
    applyRoomCut(s,{...cmd,choices:cmd.choices.slice(2)});
    expect(compileTimeline(s.timeline).videoSpans.map(v=>v.shotId)).toEqual(["s2"]);
    expect(roomCutInventory(s)?.spans).toEqual([]);
  });

  it("不覆盖已采用和锁定片段，混音时保留原声与独立轨并静音新增素材", () => {
    const s = snapshot(),cmd=command();
    applyRoomCut(s,{...cmd,choices:cmd.choices.slice(0,1)});
    s.production.takeSelections[0]!.locked=true;
    s.timeline={...s.timeline, audioMode:"mixed", tracks:[
      {...s.timeline.tracks[0]!, clips:s.timeline.tracks[0]!.clips.map(c=>({...c,audio:{participation:"native-mix",gain:0.7}}))},
      {id:"music",kind:"audio",clips:[{id:"ambient",assetId:"bed",audioRole:"ambience",timelineStartTick:0,sourceInTick:0,sourceOutTick:48000}]},
    ]};
    const prior=compileTimeline(s.timeline);
    expect(()=>applyRoomCut(s,cmd)).toThrow();
    expect(()=>applyRoomCut(s,{...cmd,choices:cmd.choices.slice(2)})).toThrow();
    applyRoomCut(s,{...cmd,choices:cmd.choices.slice(1)});
    const after=compileTimeline(s.timeline);
    expect(after.videoSpans[0]).toEqual(prior.videoSpans[0]);
    expect(after.videoSpans[1]!.nativeAudio).toBeUndefined();
    expect(after.audioSpans).toEqual(prior.audioSpans);
    expect(s.production.takeSelections[0]?.locked).toBe(true);
  });

  it("不采纳锁镜、旧稿、旧图、退回、控制回片或其它分集，不能调换受审范围", () => {
    const s=snapshot(), cmd=command();
    const change={...cmd.choices[1]!,sha256:"b".repeat(64)};
    expect(()=>roomCutWindows(s,{...cmd,episodeId:"other"})).toThrow();
    expect(()=>roomCutWindows(s,{...cmd,choices:[change]})).toThrow();
    expect(()=>roomCutWindows(s,{...cmd,choices:cmd.choices.slice().reverse()})).toThrow();
    s.production.takeSelections.push({shotId:"s1",locked:true});
    expect(()=>roomCutWindows(s,cmd)).toThrow();
    s.production.takeSelections=[];
    const take = s.production.takes[1]!;
    for(const basis of [{scriptRevision:"old"},{proposalId:"old"},{referenceCandidateIds:["old"]},
      {stageGuide:{}},{sourceInTick:0},{sourceOutTick:tick*111}]) {
      Object.assign(s.production.takes[1] = {...take},basis);
      expect(()=>roomCutWindows(s,cmd)).toThrow();
    }
    s.production.takes[1]=take;
    s.film.revisionCards=[{disposition:"reject",evidence:{targetIndex:0,basis:{
      targets:[{...take,sha256:cmd.choices[1]!.sha256}],
    }}}] as unknown as Snapshot["film"]["revisionCards"];
    expect(roomCutInventory(s)?.rows[1]!.excluded[0]).toContain("否决");
    expect(()=>roomCutWindows(s,cmd)).toThrow();
  });

  it("小数秒计划按帧格处理，未勾选不截头尾，时长不足不补帧", () => {
    const s=snapshot(),cmd=command();
    const rows=roomCutInventory(s)!.rows;
    expect(rows.map(r=>r.frames)).toEqual([22,35,30]);
    expect(roomCutWindows(s,cmd).map(w=>(w.sourceOutTick-w.sourceInTick)/tick)).toEqual([30,30,30]);
    cmd.choices[1]!.offsetFrames=0;
    expect(()=>roomCutWindows(s,cmd)).toThrow("计划窗");
    delete cmd.choices[1]!.offsetFrames;
    for (const invalid of [NaN,1.4,-1,9]) {
      cmd.choices[0]!.offsetFrames=invalid;
      expect(()=>roomCutWindows(s,cmd)).toThrow("计划窗");
    }
    cmd.choices[0]!.offsetFrames=4;
    applyRoomCut(s,cmd);
    const result=compileTimeline(s.timeline);
    expect(result.totalFrames).toBe(82);
    expect(result.videoSpans.map(v=>[v.sourceInTick/tick,v.sourceOutTick/tick])).toEqual([[4,26],[30,60],[60,90]]);
  });

  it("真实媒体预览不写工程，整批采用可跨重开撤销或重做，同长替换拒绝且整批不落盘", async()=>{
    const root = await mkdtemp(join(tmpdir(),"v4-room-cut-")),dir=join(root,"project");
    let repo=createProject<TimelineDocument>(dir,{
      projectId:"project",title:"试剪",scriptText:text.join("\n"),episodes:[episode],timeline,
    });
    function run(c:ProjectCommand<TimelineDocument>){
      return repo.execute({operationId:randomUUID(),expectedRevision:repo.snapshot().revision,command:c});
    }
    try{
      const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG??"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE??"ffprobe"};
      const path=join(root,"source.mp4");
      await runMedia(tools.ffmpegPath,["-v","error","-f","lavfi","-i","testsrc2=s=64x64:r=30:d=3",
        "-f","lavfi","-i","sine=frequency=490:sample_rate=48000:duration=3",
        "-c:v","libx264","-threads","1","-video_track_timescale","240000","-c:a","aac",path]);
      const asset=await importMedia(path,dir,tools);
      run({type:"addAsset",asset});
      const scriptRevision=repo.snapshot().film.scriptRevision;
      run({type:"setFilmOutline",outline:{id:"o",scriptRevision,beats,entities:[],scenes}});
      run({type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots}});
      run({type:"adoptDirectorProposal",proposalId:"p"});
      const before=run({type:"registerShotGroup",groupId:"group",sourceSha256:asset.sha256,takes:makeTakes(scriptRevision,asset.id)});
      const cmd=command(asset.sha256);
      const draft=repo.snapshot();
      applyRoomCut(draft,cmd);
      const {plan,options}=prepareProductionComposition(draft,{validateAppliedVoice:true});
      const preview=await exportMp4(plan,id=>repo.resolveAssetPath(id),join(root,"preview.mp4"),tools,undefined,options);
      expect(preview.probe.durationTick).toBe(720000);
      expect(repo.snapshot()).toEqual(before);
      const after=run(cmd);
      expect(after.revision).toBe(before.revision+1);
      expect(after.timeline).toEqual(draft.timeline);
      expect(after.production.takeSelections.map(t=>t.takeId)).toEqual(["t0","t1","t2"]);
      repo.close();
      repo=openProject<TimelineDocument>(dir);
      const undone=repo.undo(after.revision,randomUUID());
      expect(undone.timeline).toEqual(before.timeline);
      expect(undone.production).toEqual(before.production);
      const original=await readFile(path),damaged=Buffer.from(original);
      damaged[damaged.length-1]=damaged[damaged.length-1]!^1;
      const managed=repo.resolveAssetPath(asset.id);
      await writeFile(managed,damaged);
      const actual = await readFile(managed);
      expect(actual.byteLength).toBe(asset.byteLength);
      expect(createHash("sha256").update(actual).digest("hex")).not.toEqual(asset.sha256);
      expect(()=>repo.redo(undone.revision,randomUUID())).toThrow(/^试剪素材内容已变更。$/u);
      expect(repo.snapshot()).toEqual(undone);
      await writeFile(managed,original);
      const restored=repo.redo(undone.revision,randomUUID());
      expect(restored.timeline).toEqual(after.timeline);
      expect(await readFile(path)).toEqual(original);
    }finally{
      repo.close();
      await rm(root,{recursive:true,force:true});
    }
  },30000);
});
