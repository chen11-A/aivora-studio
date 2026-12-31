import { it, expect } from "vitest";
import type { Snapshot } from "../app/contracts";
import type { DirectorShot } from "../film";
import { artKey } from "./art";
import { artContinuity } from "./art-continuity";

const shots:DirectorShot[]=["a","b"].map(id=>({id,sceneId:"room",title:id,beatIds:[],lines:[],
  referenceEntityIds:[id],durationTick:240000}));
const a=shots[0]!,b=shots[1]!;
function snapshot():Snapshot {
  const scene={id:"room",episodeId:"e",title:"店"};
  return {
    revision:1,schemaVersion:1,canUndo:false,canRedo:false,
    project:{id:"p",title:"店",scriptText:"信"},episodes:[{id:"e",title:"一"}],scenes:[scene],shots,
    stage:{worlds:[],bindings:[]},assets:[],
    timeline:{version:1,frameRate:{num:30,den:1},width:640,height:360,audioMode:"tracks",
      tracks:[{id:"v",kind:"video",clips:[b,a].map(({id},i)=>({id,shotId:id,assetId:id,
        sourceInTick:0,sourceOutTick:240000,timelineStartTick:i*240000}))}]},
    production:{activeEpisodeId:"e",jobs:[],takes:[],takeSelections:[],episodeTimelines:[],episodeOverlays:[],subtitleDocuments:[]},
    film:{scriptRevision:"w",previousOutlines:[],scriptSources:[],variants:[],candidates:[],adoptions:[],
      outline:{id:"o",scriptRevision:"w",scenes:[scene],beats:[],entities:shots.map(({id})=>({id,kind:"prop",name:"信"}))},
      proposals:[{id:"d",outlineId:"o",scriptRevision:"w",shots}],adoptedProposalId:"d"},
  };
}
it("uses actual order and never infers prop identity or camera from shared names",()=>{
  const s=snapshot(),before=JSON.stringify(s);
  expect(artContinuity(s,a,b).join()).toContain("没有该相邻剪点");
  const rows=artContinuity(s,b,a).join();
  expect(rows).toContain("同名道具不同 ID");
  expect(rows).toContain("缺正式采用图");
  expect(rows).toContain("机位依据不足");
  expect(JSON.stringify(s)).toEqual(before);
});
it("shows the winning layer, including deliberate overrides",()=>{
  const s=snapshot();
  s.stage.studio={plans:[],reviews:[],frozen:[],layers:[
    {scope:"project",key:artKey(s,"project","p"),fields:{tone:"暖"},variants:[]},
    {scope:"scene",key:artKey(s,"scene","room"),fields:{light:"左灯"},variants:[]},
    {scope:"shot",key:artKey(s,"shot","a"),fields:{tone:"冷",light:"背光"},variants:[]},
  ]};
  const rows=artContinuity(s,b,a).join();
  expect(rows).toContain("暖（作品）→ 冷（镜头）");
  expect(rows).toContain("左灯（场次）→ 背光（镜头）");
});
