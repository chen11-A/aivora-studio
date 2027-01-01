import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProjectSnapshot } from "../core/types";
import { compileShotContinuationPlan } from "../production/continuation";
import { writerFilm, type WriterDraft, type WriterShot } from "../story/writers-room";
import type { TimelineDocument } from "../timeline";
import { assertCurrentStagePlan, samplePlannedStage, stagePlanningContext } from "./planning";
import { rebindRoom, roomDirection } from "./room-direction";
import { roomLayout } from "./room-layout";
import { roomProjection, roomShotProjection } from "./room-project";

const place:WriterShot={
  title:"递物", location:"客堂", cast:["阿宁","秦风"], props:["纸包"], action:"秦风把纸包放到桌上。",
  speaker:"",line:"",camera:"面向两人",start:"秦风持物",end:"纸包留在桌上",reveal:"纸包被放下",withhold:"",
  seconds:4,sourceQuote:"A gift.",framing:"wide",focus:"秦风",holderIn:"秦风",holderOut:"桌面",
};
const take:WriterShot={...place,title:"取物",cast:["阿宁"],props:["纸包","印章"], action:"阿宁拿起纸包。",
  start:"纸包留在桌上",end:"阿宁手持纸包",reveal:"印章露出",framing:"insert",camera:"桌前俯视",
  focus:"纸包", holderIn:"桌面",holderOut:"阿宁"};

function setting(shots=[place,take],width=1280,height=720) {
  const draft:WriterDraft={round:2,analysis:["仅供内部复核"],shots};
  const frameRate={num:30,den:1};
  let id=0;
  const {script,outline,proposal}=writerFilm(draft,{scriptRevision:"revision",episodeId:"ep",frameRate,
    targetSeconds:4*shots.length,id:()=>"entity-"+(++id)});
  const input={outline,proposal,frameRate,width,height};
  const layout=roomLayout(input,draft);
  const snapshot:ProjectSnapshot<TimelineDocument>={
    project:{id:"p",title:"测试",scriptText:script},episodes:[{id:"ep",title:"测试"}],
    revision:1,canRedo:false,canUndo:true,schemaVersion:1,
    assets:[],shots:proposal.shots,scenes:outline.scenes,
    timeline:{version:1,width,height,frameRate,tracks:[{kind:"video",id:"v",clips:[]}]},
    film:{scriptRevision:"revision",scriptSources:[{id:"revision",sha256:"f".repeat(64),text:script}],
      outline,previousOutlines:[],proposals:[proposal],adoptedProposalId:proposal.id,variants:[],adoptions:[],candidates:[]},
    production:{activeEpisodeId:"ep",episodeTimelines:[],takes:[],takeSelections:[],jobs:[],subtitleDocuments:[],episodeOverlays:[]},
    stage:{worlds:layout.worlds,bindings:[]},
  };
  const world=layout.worlds[0]!;
  return {input,draft,snapshot,layout,world,first:proposal.shots[0]!,second:proposal.shots[1]!};
}

describe("拍摄稿的三维调度",()=>{
  it("uses real scene clocks with a shared tabletop, continuous hand-off and hidden future props",()=>{
    const {snapshot,input,draft,layout,world,first,second}=setting();
    const ctx=stagePlanningContext(snapshot,first.sceneId);
    assertCurrentStagePlan(world,ctx);
    expect(roomLayout(input,draft)).toEqual(layout);
    expect(world.landmarks.some(l=>l.name==="桌面")).toBe(true);
    const bag=ctx.entities.find(e=>e.name==="纸包")!;
    const point=(n:number)=>samplePlannedStage(world,n,ctx.frameTick)!.objects.find(o=>o.entityId===bag.id)!.position;
    expect(point(0)[0]).toBeGreaterThan(point(119)[0]);
    expect(point(119)).toEqual(point(120));
    expect(point(120)[0]).toBeGreaterThan(point(239)[0]);
    expect(samplePlannedStage(world,119,ctx.frameTick)?.shotId).toBe(first.id);
    expect(samplePlannedStage(world,120,ctx.frameTick)?.shotId).toBe(second.id);
    expect(roomDirection(snapshot,first)).not.toMatch(/仅供内部|印章|entity-/);
    expect(roomDirection(snapshot,first)).toContain("落幅构图");
    expect(roomDirection(snapshot,second)).toContain("特写");
    expect(roomDirection(snapshot,second,3)).toContain("续接构图");
    expect(()=>roomDirection(snapshot,second,4)).toThrow(/超出/);
  });

  it("projects the actual aspect, reports centre occlusion without inferring a grasp",()=>{
    const {world,input}=setting();
    const sample=samplePlannedStage(world,0,8000)!;
    const wide=roomProjection(sample,input.outline.entities,16/9);
    const narrow=roomProjection(sample,input.outline.entities,9/16);
    expect(wide.find(m=>m.name==="秦风")!.x).toBeLessThan(narrow.find(m=>m.name==="秦风")!.x);
    sample.landmarks.push({id:"screen",name:"测试屏障",position:[0,1,1.6],size:[8,5,.1]});
    expect(roomProjection(sample,input.outline.entities,16/9).find(m=>m.name==="秦风")!.obstruction).toBe("测试屏障");
    const p=roomShotProjection(world,world.planning!.shots[0]!,input.outline.entities,16/9,8000);
    expect(p.last.map(o=>o.name)).not.toContain("印章");
  });

  it("catches a support change and reversed order, avoids leaking one scene into the next",()=>{
    const {layout}=setting([place,{...take,cast:["秦风","阿宁"],holderIn:"阿宁"},{...place,location:"门外"}]);
    expect(layout.issues.join(" ")).toMatch(/顺序/);
    expect(layout.issues.join(" ")).toMatch(/复核交接/);
    expect(layout.worlds).toHaveLength(2);
    expect(layout.worlds[1]!.planning!.shots[0]!.performanceInTick).toBe(0);
  });

  it("requires explicit re-review on new reference selection and rejects timing edits",()=>{
    const {snapshot,first,world}=setting();
    const entityId=first.referenceEntityIds[0]!;
    snapshot.assets.push({id:"img",name:"背景",kind:"image",sha256:"a".repeat(64),byteLength:1,relativePath:"a.png"});
    snapshot.film.candidates.push({id:"c",entityId,assetId:"img",outlineId:snapshot.film.outline!.id,
      scriptRevision:"revision",role:"primary"});
    snapshot.film.adoptions.push({candidateId:"c",entityId,role:"primary"});
    const ctx=stagePlanningContext(snapshot,first.sceneId);
    expect(()=>roomDirection(snapshot,first)).toThrow(/调度/);
    const next=rebindRoom(world,ctx)!;
    expect(next.cameras).toEqual(world.cameras);
    expect(rebindRoom(world,{...ctx,durationTick:ctx.durationTick+8000})).toBeUndefined();
    snapshot.stage.worlds=[next];
    expect(roomDirection(snapshot,first)).toContain("起幅构图");
    snapshot.stage.worlds=[];
    expect(roomDirection(snapshot,first)).toBe("");
  });

  it("compiles the actual video plan with composition text, without uploading proxy media",async()=>{
    const {snapshot,first}=setting();
    const dir=await mkdtemp(join(tmpdir(),"v4-room-"));
    try{
      const result=await compileShotContinuationPlan(snapshot,first.id,{
        task:"video",scope:{provider:"google",accountId:"a",credentialRevision:"r",billingScope:"b",remoteProjectId:"p",
          model:"m",modelVersion:"1",apiVersion:"v1beta"},
        checkedAt:0,expiresAt:1,status:"verified",sourceUrl:"local",
        omni:{modes:["text"],resolutions:["360p"]},
      },()=>{throw Error("禁止附加灰模");},dir,{ffmpegPath:"ffmpeg",ffprobePath:"ffprobe"});
      expect(result.mode).toBe("text");
      expect(result.references).toEqual([]);
      expect(result.prompt).toContain("按已排机位构图");
      expect(result.prompt).toContain("纸包最后在桌面");
      expect(result.prompt).not.toMatch(/仅供内部|印章/);
    }finally{await rm(dir,{recursive:true,force:true});}
  });
});
