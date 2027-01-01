import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Snapshot } from "../app/contracts";
import type { PropCue } from "../story/shot-cues";
import { writerFilm, type WriterDraft, type WriterShot } from "../story/writers-room";
import { PropContinuity } from "../ui/PropContinuity";
import { propContinuity } from "./prop-continuity";

const comb:PropCue={
  name:"发梳",key:"梳子",holderIn:"孟青",handIn:"右手",holderOut:"孟青",handOut:"右手",
  stateIn:"已取出",stateOut:"停在耳侧",
};
const chain:PropCue={
  name:"银表链",key:"表链",holderIn:"孟青",handIn:"右手",holderOut:"小周",handOut:"左手",
  stateIn:"垂下",stateOut:"收拢",
};
const holder=(name:string):PropCue=>({...comb,name,key:name,stateIn:"",stateOut:""});
function shot(cues:PropCue[],over:Partial<WriterShot>={}):WriterShot {
  return {
    title:"递物",location:"厅堂",cast:["孟青","小周"],props:cues.map(c=>c.name),propCues:cues,
    action:"两人对视。",speaker:"",line:"",start:"桌旁站定",end:"看向彼此",reveal:"注视",withhold:"",
    camera:"双人平视",framing:"medium",focus:cues[0]?.name??"小周",seconds:4,
    sourceQuote:"a gift",holderIn:cues[0]?.holderIn??"",holderOut:cues[0]?.holderOut??"",...over,
  };
}
function setup(shots:WriterShot[]) {
  const draft:WriterDraft={round:2,analysis:["私密评语"],shots};
  let next=0;
  const frameRate={num:30,den:1},scriptRevision="draft-second";
  const {script,proposal,outline}=writerFilm(draft,{
    scriptRevision,episodeId:"e",frameRate,id:()=>"id-"+ ++next,targetSeconds:4*shots.length,
  });
  const snapshot:Snapshot={
    schemaVersion:1,revision:1,canUndo:false,canRedo:false,episodes:[{id:"e",title:"测试"}],
    project:{id:"p",title:"测试",scriptText:script},scenes:outline.scenes,shots:proposal.shots,assets:[],
    film:{scriptRevision,outline,scriptSources:[{id:scriptRevision,sha256:"a".repeat(64),text:script}],
      proposals:[proposal],adoptedProposalId:proposal.id,previousOutlines:[],adoptions:[],variants:[],candidates:[],
      writers:{entries:[{requestId:"second",result:draft,createdAt:0,model:"m",responseId:"id",
        projectBasis:"basis",bodyDigest:"digest",sourceId:"s",episodeId:"e",brief:"brief",
        targetSeconds:4*shots.length,parentId:"old"}]}},
    production:{activeEpisodeId:"e",episodeTimelines:[],takes:[],takeSelections:[],jobs:[],subtitleDocuments:[],episodeOverlays:[]},
    stage:{worlds:[],bindings:[]},
    timeline:{version:1,width:1280,height:720,frameRate,tracks:[{id:"v",kind:"video",clips:[]}]},
  };
  const id=(i:number)=>proposal.shots[i]!.id;
  return {snapshot,proposal,outline,id,read:(i:number)=>propContinuity(snapshot,id(i))};
}
const give=shot([chain,{...comb,name:"玳瑁梳",handIn:"左手",handOut:"左手",stateIn:"贴胸",stateOut:"贴胸"}],
  {action:"孟青递出银表链，小周接住，孟青松手。",withhold:"尚未说明为何卖掉旧表"});

describe("分镜道具连续性",()=>{
  afterEach(()=>{vi.unstubAllGlobals();});
  it("matches renamed props by ID, keeps the prior grip local and warns on hand changes and lost props",()=>{
    const {read,snapshot,id}=setup([shot([comb,{...holder("礼盒"),handOut:"左手"}]),give,
      shot([holder("隐情证据")],{reveal:"关键答案"})]);
    const initial=JSON.stringify(snapshot);
    const note=read(1);
    expect(note.rows.join(" ")).toContain("玳瑁梳（梳子）　孟青右手·停在耳侧 → 孟青左手·贴胸");
    expect(note.issues.join(" ")).toMatch(/换手/u);
    expect(note.issues.join(" ")).toMatch(/礼盒本镜未列/u);
    expect(note.issues.join(" ")).toMatch(/银表链.*从哪里取出/u);
    expect(note.direction).toContain("接稳再松手");
    expect(note.direction).toContain("链节和两端");
    expect(note.direction).not.toMatch(/隐情证据|关键答案|礼盒|私密评语|卖掉|表壳|停在耳侧/u);
    expect(read(0).direction).not.toContain("链");
    vi.stubGlobal("React",React);
    const html=renderToStaticMarkup(React.createElement(PropContinuity,{snapshot,shotId:id(1)}));
    expect(html).toContain("交接记录和疑点仅供本地核对");
    expect(html).toContain("掌心的高光");
    expect(html).not.toMatch(/隐情证据|关键答案|私密评语|卖掉/u);
    expect(JSON.stringify(snapshot)).toBe(initial);
  });

  it("keeps a confirmed lead separate from an unregistered second object in legacy staging",()=>{
    const prior=shot([holder("手中礼物")],{propCues:undefined,action:"取出玳瑁梳，举到耳侧。"});
    const now=shot([chain],{propCues:undefined,action:"孟青递出银表链，小周左手托住。",
      start:"孟青左臂收起梳子，右手展开银表链。",withhold:"怀表未出现"});
    const {read,snapshot}=setup([prior,now]);
    const entry=snapshot.film.writers!.entries[0]!;
    if (!("shots" in entry.result)) throw Error("应有剧本");
    entry.result.art=[{name:"银表链",look:"银色细链，简洁无坠"}];
    const note=read(1);
    expect(note.issues.join("")).toContain("梳子 只见于动作文字");
    expect(note.rows.join("")).toContain("孟青（手别待核）");
    expect(note.direction).toContain("链节和两端");
    expect(note.direction).toContain("只见同一条链身");
    expect(note.direction).toContain("接稳再松手");
    expect(note.direction).not.toMatch(/怀表|表壳|梳子|孟青|左手|右手|左臂/u);
  });

  it("does not assert the absence of a watch or complete release against the approved plan",()=>{
    const withWatch=shot([chain,holder("怀表")],{action:"孟青递出银表链，双方未松手。"});
    const {read}=setup([withWatch]);
    expect(read(0).direction).toBe("");
    expect(read(0).issues.join("")).toContain("分离还是相连");
    const delayed=setup([{...give,withhold:"表链尚未露出"}]);
    expect(delayed.read(0).issues.join("")).toContain("受隐藏限制");
    expect(delayed.read(0).direction).toBe("");
  });

  it("never borrows a different action's receipt, another location's hand or a bare mention",()=>{
    const last=shot([comb],{location:"街口"});
    const pair=setup([last,shot([chain,holder("钥匙")],{action:"孟青递出钥匙。" })]);
    expect(pair.read(1).rows.join("")).not.toContain("停在耳侧");
    expect(pair.read(1).direction).not.toContain("接稳再松手");
    const spoken=setup([shot([holder("纸包")],{speaker:"孟青",line:"礼盒里有表链。",withhold:"盒内物品未现"})]);
    expect(spoken.read(0).direction).toBe("");
    expect(spoken.read(0).issues.join("")).not.toContain("表壳");
  });

  it("keeps missing evidence unknown and declines to append instructions to changed or unbound plans",()=>{
    const earlier=shot([comb],{propCues:undefined});
    const now=shot([chain,comb],{propCues:undefined,action:"孟青递出银表链。"});
    const {read,snapshot,proposal,outline}=setup([earlier,now]);
    expect(read(1).issues.join("")).toContain("不能推定已经换手");
    expect(read(1).rows.join("")).toContain("承载待核");
    expect(read(1).direction).toContain("链节和两端");
    const p=proposal.shots[1]!;
    const valid=p.referenceEntityIds;
    p.referenceEntityIds=[];
    expect(read(1).direction).toBe("");
    p.referenceEntityIds=valid;
    outline.beats[1]!.reveal!.show="另一份持物要求";
    expect(read(1).direction).toBe("");
    snapshot.film.scriptRevision="another";
    expect(read(1).rows).toEqual([]);
    expect(read(1).direction).toBe("");
  });
});
