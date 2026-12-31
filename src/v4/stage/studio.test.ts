import { expect, it } from "vitest";
import type { DirectorShot } from "../film";
import { selectShotReferenceCandidates } from "../film/shot-references";
import type { TimelineClip } from "../timeline";
import { previewArt, type Input } from "./art";
import { contactReport, emptyObservation, type Observation } from "./contact";
import { cutState, projectedEnd } from "./cut-state";
import { initialRehearsal, localRehearsal, rehearsalState, type Rehearsal } from "./rehearsal";
import { applyStudioChange, joinIssues, shotStudio } from "./studio";

const sec = 240000;
const episode = { id: "e", title: "试排" };
const scene = { id: "room", episodeId: episode.id, title: "书店" };
const shots: DirectorShot[] = ["18", "19", "20"].map(id => ({
  id, sceneId: scene.id, title: id, beatIds: [], lines: [], referenceEntityIds: ["book"], durationTick: 5*sec,
}));
const a = shots[0]!, b = shots[1]!, c = shots[2]!;
const clip: TimelineClip = { id: "first", shotId: a.id, takeId:"v", assetId:"movie", timelineStartTick:0, sourceInTick:0, sourceOutTick:5*sec };
const base = { scriptRevision:"writer", outlineId:"screenplay" };
function project(video: TimelineClip[] = [clip]): Input {
  return {
    project: { id:"p", title:"排练", scriptText:"抽出" },
    episodes:[episode], scenes:[scene], shots,
    stage:{ worlds:[],bindings:[] },
    timeline: { version:1, frameRate:{num:30,den:1}, width:640, height:360, audioMode:"tracks",
      tracks:[{ id:"v1", kind:"video", clips:video }] },
    production: { activeEpisodeId:episode.id, episodeTimelines:[], jobs:[], takes:[
      {...base,id:"v", assetId:"movie", shotId:a.id, proposalId:"script", referenceCandidateIds:[], sourceInTick:0,sourceOutTick:5*sec},
    ], takeSelections:[{ shotId:a.id, takeId:"v", locked:false }], subtitleDocuments:[], episodeOverlays:[] },
    assets:[
      { id:"movie", kind:"video", name:"片", relativePath:"v.mp4", sha256:"1".repeat(64), byteLength:30, durationTick:5*sec },
      { id:"green", kind:"image", name:"深绿书", relativePath:"green.png", sha256:"2".repeat(64), byteLength:50 },
    ],
    film: {
      scriptRevision:base.scriptRevision, scriptSources:[], previousOutlines:[],
      outline:{ scriptRevision:base.scriptRevision, id:base.outlineId, scenes:[scene], entities:[{id:"book", name:"书", kind:"prop"}], beats:[] },
      variants:[{...base,id:"open",entityId:"book",name:"摊开"}],
      proposals:[{ ...base, id:"script", shots }], adoptedProposalId:"script",
      candidates:[{ ...base,id:"master",entityId:"book",assetId:"green",role:"prop" }],
      adoptions:[{entityId:"book",role:"prop",candidateId:"master"}],
    },
  };
}
const put = (s: Input, shot: DirectorShot, plan: Rehearsal) =>
  applyStudioChange(s, {kind:"plan",shotId:shot.id,plan,basis:cutState(s,shot).basis});
const see = (s: Input, observation: Observation) =>
  applyStudioChange(s, {kind:"observe",shotId:a.id,observation,basis:cutState(s,a).basis});

it("shows changes only for effective fields, preserves frozen and locked shots", () => {
  const s = project();
  applyStudioChange(s,{kind:"art",scope:"scene",ids:["room"],fields:{light:"柜台黑罩灯"}});
  applyStudioChange(s,{kind:"art",scope:"shot",ids:[a.id,b.id],fields:{costume:"酒红袖",finish:"仅内部标注"}});
  applyStudioChange(s,{kind:"freeze",shotIds:[a.id],frozen:true});
  s.production.takeSelections.push({shotId:c.id,locked:true});
  const before=shotStudio(s,a).basis;
  const change={kind:"art" as const,scope:"project" as const,ids:["p"],fields:{tone:"冷雨窗"}};
  expect(previewArt(s,change).diff.filter(x=>x.before.basis!==x.after.basis).map(x=>x.shot.id)).toEqual([b.id]);
  applyStudioChange(s,change);
  expect(shotStudio(s,a).basis).toBe(before);
  expect(shotStudio(s,c).visualStyle).toBe("场景光源与灯位 柜台黑罩灯");
  expect(shotStudio(s,b).visualStyle).toContain("酒红袖");
  expect(shotStudio(s,b).visualStyle).not.toContain("仅内部标注");
  s.timeline={...s.timeline,width:360,height:640};
  expect(shotStudio(s,a).issues.join()).toMatch(/画幅/);
});
it("never substitutes a master or a new image for a missing pinned version", () => {
  const s=project();
  expect(selectShotReferenceCandidates(s.film,{...a,variantOverrides:{book:"open"}})).toEqual([]);
  applyStudioChange(s,{kind:"art",scope:"shot",ids:[a.id],fields:{},variant:{entityId:"book",variantId:"open"}});
  expect(shotStudio(s,a).issues.join()).toContain("缺少");
  expect(shotStudio(s,a).references).toEqual([]);
  expect(shotStudio(s,b).references[0]?.id).toBe("master");
  expect(()=>applyStudioChange(s,{kind:"freeze",shotIds:[a.id],frozen:true})).toThrow(/补图/);
  applyStudioChange(s,{kind:"freeze",shotIds:[b.id],frozen:true});
  s.assets[1]!.sha256="d".repeat(64);
  expect(shotStudio(s,b).issues.join()).toContain("替换");
  expect(shotStudio(s,b).references).toHaveLength(0);
});
it("keeps one hinge under a reverse camera and detects a second push", () => {
  const s=project();
  const door={...initialRehearsal("door",5),anchor:"铜铃门",ring:"hit" as const};
  const reverse={...door,camera:"back" as const,relation:"reverse" as const};
  const front=localRehearsal("room",door,sec,5*sec),back=localRehearsal("room",reverse,sec,5*sec);
  expect(front.objects).toEqual(back.objects);
  expect(front.camera.position[2]*back.camera.position[2]).toBeLessThan(0);
  const start=localRehearsal("room",door,0,5*sec);
  const position=(sample:typeof start,id:string)=>sample.objects.find(part=>part.id===id)!.position;
  for(const id of ["门楣挂点","门轴","门槛"])expect(position(front,id)).toEqual(position(start,id));
  for(const id of ["铃","把手","跨槛"])expect(position(front,id)).not.toEqual(position(start,id));
  const opposite=localRehearsal("room",{...door,angleOut:80},sec,5*sec);
  expect(position(front,"把手")).not.toEqual(position(opposite,"把手"));
  expect(position(front,"右手估位")).toEqual(position(opposite,"右手估位"));
  expect(position(front,"右手估位")).not.toEqual(position(front,"把手"));
  put(s,a,door);
  see(s,{...emptyObservation(149),anchor:"铜铃门",phase:"door",hinge:"left",angle:48,crossing:50,visibility:"clear",bell:"hit"});
  expect(joinIssues(s,b,reverse,cutState(s,b)).join()).toMatch(/倒退.*起铃/);
  expect(joinIssues(s,b,{...reverse,angleIn:48,crossingIn:50,ring:"tail"},cutState(s,b))).toEqual([]);
  see(s,{...emptyObservation(149),phase:"door",visibility:"finger"});
  expect(joinIssues(s,b,reverse,cutState(s,b)).join()).toContain("不可核实");
});
it("uses last displayed source tick at 3.2, 3.6, 4.0 exclusive, 4.1 and 5 sec", () => {
  const pull=initialRehearsal("pull",5);
  expect(rehearsalState(pull,78*10000,5*sec).distance).toBe(0);
  expect(rehearsalState(pull,79*10000,5*sec).distance).toBeGreaterThan(0);
  expect(rehearsalState(pull,96*10000,5*sec).exposed).toBeCloseTo(6);
  for (const frames of [96,108,120,123,150]) {
    const s=project([{...clip,sourceOutTick:frames*8000}]);
    const actual=projectedEnd(cutState(s,a),pull,a.durationTick)!;
    expect(actual.t).toBe((frames-1)*8000);
    expect(actual.marginSec >= 0).toBe(frames>120);
    expect(joinIssues(s,b,initialRehearsal("release",5),cutState(s,b)).length).toBeGreaterThan(0);
  }
});
it("accounts for hold, speed and zero-weight dissolve contributors", () => {
  const held=project([{...clip,sourceInTick:96*8000,retime:{kind:"hold",outputFrames:66}}]);
  expect(cutState(held,a).end?.sourceTick).toBe(96*8000);
  const fast=project([{...clip,retime:{kind:"speed",num:2,den:1}}]);
  expect(cutState(fast,a).end?.sourceTick).toBe(148*8000);
  const dissolve=project([clip,{...clip,shotId:b.id,id:"second",sourceInTick:sec,timelineStartTick:5*sec,
    transitionIn:{kind:"dissolve",frames:8,leftClipId:"first"}}]);
  expect(cutState(dissolve,a).lastFrame).toBe(148);
  expect(cutState(dissolve,a).end?.combined).toBe(true);
  expect(cutState(dissolve,b).firstFrame).toBe(143);
  expect(()=>see(dissolve,emptyObservation(148))).toThrow(/单一/);
});
it("invalidates stacking approval after a recut", () => {
  const s=project();
  const p={...initialRehearsal("still",5),executor:"model" as const,sourceMotion:"moving" as const};
  put(s,a,p);
  expect(shotStudio(s,a).issues.join()).toContain("叠加");
  put(s,a,{...p,permitStack:true});
  expect(shotStudio(s,a).issues).toEqual([]);
  s.timeline=project([{...clip,sourceOutTick:4*sec}]).timeline;
  expect(shotStudio(s,a).issues.join()).toContain("已变化");
});
function mark(frame: number, phase: Observation["phase"], x: number): Observation {
  return {...emptyObservation(frame),phase,anchor:"同页左边",visibility:"clear",length:1,
    marks:{spineTop:[.7,.1],spineBottom:[.7,.9],edgeTop:[.4,.1],edgeBottom:[.4,.9],corner:[x,.4],finger:[x+.02,.4]}};
}
it("cannot pool attempts, unknown length, finger drift or a camera push", () => {
  const grip=mark(40,"grip",.37),slide=mark(80,"pull",.3),held=mark(149,"held",.25);
  expect(contactReport([grip,slide,held],149).exposed).toBeCloseTo(.5);
  expect(contactReport([grip,slide,held],149).reason).toBe("");
  expect(contactReport([grip,slide,{...held,attempt:2}],149).reason).toBeTruthy();
  expect(contactReport([grip,slide,{...held,length:null}],149).reason).toContain("未知");
  expect(contactReport([grip,slide,{...held,marks:{...held.marks,finger:[.45,.4]}}],149).reason).toContain("滑移");
  expect(contactReport([grip,mark(60,"lifted",.31),slide,held],149).reason).toBeTruthy();
  const zoom=mark(149,"held",.25);
  zoom.marks.spineTop=[.8,.1]; zoom.marks.spineBottom=[.8,.9];
  zoom.marks.edgeTop=[.3,.1]; zoom.marks.edgeBottom=[.3,.9];
  expect(contactReport([grip,mark(80,"pull",.37),zoom],149).reason).toContain("位移");
});

it("links scenes only through an explicit adjacent same-door rehearsal", () => {
  const second={...b,sceneId:"inside"};
  const s=structuredClone(project());
  s.scenes.push({...scene,id:"inside"});
  s.film.proposals[0]!.shots[1]=second;
  const door={...initialRehearsal("door",5),anchor:"铜铃门",angleOut:47,crossingOut:0};
  const link:Rehearsal={...door,relation:"threshold",fromShot:a.id,camera:"back",angleIn:47,
    angleOut:82,crossingOut:100,ring:"hit"};
  put(s,a,door);
  expect(()=>put(s,second,{...link,relation:"reverse"})).toThrow(/场次/);
  expect(()=>put(s,second,{...link,anchor:"侧门"})).toThrow(/门框/);
  expect(()=>put(s,second,{...link,fromShot:c.id})).toThrow(/相邻/);
  put(s,second,link);
  expect(shotStudio(s,second).issues.join()).toContain("不可核实");
  see(s,{...emptyObservation(149),anchor:door.anchor,phase:"door",hinge:"left",angle:47,crossing:0,visibility:"clear",bell:"none"});
  expect(shotStudio(s,second).issues.join()).toContain("已变化");
  put(s,second,link);
  expect(shotStudio(s,second).issues).toEqual([]);
  expect(shotStudio(s,second).continuityMode).toBe("camera-switch");
  expect(joinIssues(s,second,{...link,angleIn:48},cutState(s,second)).join()).toContain("实测出点");
  const switched={...s,scenes:s.scenes.map(x=>x.id===scene.id?{...x,episodeId:"other"}:x)};
  expect(()=>put(switched,second,link)).toThrow(/同集/);
});
