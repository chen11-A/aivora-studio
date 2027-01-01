import { describe, expect, it } from "vitest";
import { Euler, PerspectiveCamera, Vector3 } from "three";
import { writerFilm, type WriterDraft, type WriterShot } from "../story/writers-room";
import { type PropCue } from "../story/shot-cues";
import { ticksPerFrame } from "../timeline";
import { samplePlannedStage } from "./planning";
import { propGeometry } from "./prop-geometry";
import { propPlan } from "./prop-rehearsal";
import { roomLayout } from "./room-layout";

const gift:PropCue={name:"方礼盒",key:"礼盒",holderIn:"青夏",handIn:"右手",holderOut:"周芸",handOut:"双手",
  stateIn:"系绳",stateOut:"系绳"};
const timing=(events:[string,number][]):NonNullable<WriterShot["timing"]>=>({
  nodes:events.map(([action,endMs])=>({action,endMs})),speech:"none",node:0,speechMs:-1,
});
const giving:WriterShot={
  title:"交接",location:"客厅",cast:["青夏","周芸"],props:["方礼盒"],propCues:[gift],
  action:"青夏递出方礼盒，周芸双手接稳，青夏松手。",speaker:"",line:"",camera:"平视",start:"青夏持盒",
  end:"周芸持盒",reveal:"交接完成",withhold:"",seconds:4,sourceQuote:"A gift.",framing:"medium",
  focus:"方礼盒",holderIn:"青夏",holderOut:"周芸",
  timing:timing([["递出方礼盒",1100],["双手接稳",2000],["青夏松手",2600]]),
};
const opened:PropCue={...gift,name:"纸包",holderIn:"周芸",handIn:"双手",handOut:"左手",stateOut:"打开"};
const comb:PropCue={name:"发梳",key:"木梳",holderIn:"",handIn:"",stateIn:"盒内",holderOut:"周芸",handOut:"右手",stateOut:"已取出"};
const useComb:WriterShot={...giving,title:"取物",props:["纸包","发梳"],propCues:[opened,comb],
  action:"解开棉绳，打开纸包，取出发梳，举到耳侧",start:"周芸双手托住纸包",end:"梳子停在耳侧",
  timing:timing([["解开棉绳",500],["打开纸包",1000],["取出发梳",1700],["举到耳侧",2700]]),
  holderIn:"周芸",focus:"发梳"};
function scene(shots:WriterShot[],fps=24) {
  const draft:WriterDraft={round:2,analysis:[],shots};
  let i=0;
  const frameRate={num:fps,den:1};
  const period=ticksPerFrame(frameRate);
  const {outline,proposal}=writerFilm(draft,{scriptRevision:"local",frameRate,episodeId:"e",
    targetSeconds:shots.length*4,id:()=>"local-"+(++i)});
  const {worlds,review}=roomLayout({outline,proposal,width:1280,height:720,frameRate},draft);
  const world=worlds[0]!;
  const at=(index:number,frame:number)=>samplePlannedStage(world,
    world.planning!.shots[index]!.performanceInTick/period+frame,period)!;
  const draw=(index:number,frame:number)=>propGeometry(propPlan(draft,index),at(index,frame),outline.entities,16/9,frame/fps);
  return {draft,at,draw,world,outline,review};
}

describe("手物排练只供本机核对",()=>{
  const oldHandoff={...giving,propCues:undefined,timing:undefined,
    action:"青夏向右递出方礼盒，周芸双手接稳后青夏松手。"};
  it("无时码交接保留每帧托点，片中双方共同接触后才撤手，反向拖动也一致",()=>{
    const {draw}=scene([oldHandoff],30);
    const meet=draw(0,66);
    for (let f=0;f<120;f++) {
      const s=draw(0,f);
      expect(s.blocked,"frame "+f).toEqual([]);
      const box=s.placed[0]!.point;
      const holding=s.palms.filter(p=>p.touch);
      expect(holding.length,"frame "+f).toBeGreaterThan(0);
      for(const palm of holding) {
        expect(palm.point.y+.0305).toBeCloseTo(box.y-.0305,6);
        expect(Math.abs(palm.point.x-box.x)).toBeLessThan(.1175);
        expect(Math.abs(palm.point.z-box.z)).toBeLessThan(.0755);
      }
      if(f>=52 && f<=68) {
        expect(holding.some(p=>p.name.startsWith("青夏"))).toBe(true);
        expect(holding.filter(p=>p.name.startsWith("周芸"))).toHaveLength(2);
      }
    }
    expect(draw(0,119).hands.join(" ")).not.toContain("青夏");
    expect(draw(0,66)).toEqual(meet);
  });
  it("站位过远时暂停整段交接，不显示仍在空中移动的盒子",()=>{
    const {draft,at,outline}=scene([oldHandoff],30);
    for (const f of [0,66,119]) {
      const sample=at(0,f);
      sample.objects.filter(o=>o.shape==="capsule").forEach(o=>{o.position[0]*=2;});
      const result=propGeometry(propPlan(draft,0),sample,outline.entities,16/9,f/30);
      expect(result.blocked.join(" ")).toContain("无法共同托住盒底");
      expect(result.placed).toEqual([]);
      expect(result.palms.some(p=>p.touch)).toBe(false);
    }
  });
  it("举梳时俯看覆盖手、头和两物的实际边界，横竖画幅都不改主机位",()=>{
    const {draft,at,outline}=scene([useComb],30);
    const src=at(0,90);
    for (const aspect of [16/9,9/16]) {
      const view=propGeometry(propPlan(draft,0),src,outline.entities,aspect,3,"above","礼盒");
      expect(view.projected).toEqual(propGeometry(propPlan(draft,0),src,outline.entities,aspect,3).projected);
      const eye=view.sample.camera;
      const cam=new PerspectiveCamera(eye.fov,aspect,.05,300);
      cam.position.set(...eye.position);
      cam.lookAt(...eye.target);
      cam.updateMatrixWorld();
      for (const o of view.sample.objects.filter(o=>o.id.startsWith("prop-proxy:"))) {
        for (const a of [-1,1]) for (const b of [-1,1]) for (const c of [-1,1]) {
          const p=new Vector3(o.size[0]*a/2,o.size[1]*b/2,o.size[2]*c/2)
            .applyEuler(new Euler(...o.rotation)).add(new Vector3(...o.position)).project(cam);
          expect(Math.max(Math.abs(p.x),Math.abs(p.y),Math.abs(p.z))).toBeLessThan(1);
        }
      }
    }
  });
  it("旧稿次物件只凭同句唯一手持与上镜落持互证起幅，保留手别和落持未知",()=>{
    const first={...oldHandoff,props:["表链"],holderOut:"周芸",focus:"表链"};
    const next={...oldHandoff,props:["梳子","表链"],start:"两人坐下，周芸手中仍有表链，青夏仍握梳子",
      action:"两人慢慢靠坐",end:"两人相视",holderIn:"青夏",holderOut:"青夏",focus:"梳子"};
    const d:WriterDraft={round:2,analysis:[],shots:[first,next]};
    const p=propPlan(d,1);
    expect(p.items[1]).toMatchObject({entrySupport:{actor:"周芸",clause:"周芸手中仍有表链"},
      holderIn:"",handIn:"",holderOut:"",handOut:""});
    expect(p.direction).toBe("");
    expect(p.cues.join(" ")).toContain("上镜与起幅互证");
    const v=scene([first,next]).draw(1,0);
    expect(v.issues.join(" ")).not.toContain("无主");
    expect(v.hands.join(" ")).not.toContain("表链");
    for (const start of ["青夏手中仍有表链","周芸和青夏手中有表链","周芸没有表链","周芸提到表链","周芸手中空空，表链在桌上"]) {
      expect(propPlan({...d,shots:[first,{...next,start}]},1).items[1]?.entrySupport).toBeUndefined();
    }
    expect(propPlan({...d,shots:[{...first,location:"前厅"},next]},1).items[1]?.entrySupport).toBeUndefined();
  });
  it("用同一实体排先接稳再松手，承接别名并在取出前隐藏梳子",()=>{
    const {world,outline,draw,at}=scene([giving,useComb]);
    expect(outline.entities.filter(e=>e.kind==="prop").map(e=>e.name)).toEqual(["礼盒","木梳"]);
    const during=draw(0,48).hands.join(" ");
    expect(during).toContain("青夏右手");
    expect(during).toContain("周芸左手");
    expect(during).toContain("周芸右手");
    expect(draw(0,90).hands.join(" ")).not.toContain("青夏");
    const id=outline.entities.find(e=>e.name==="木梳")!.id;
    expect(at(1,23).objects.find(o=>o.entityId===id)!.position[1]).toBeLessThan(0);
    expect(draw(1,23).placed.map(p=>p.item.key)).toEqual(["礼盒"]);
    expect(draw(1,24).placed.map(p=>p.item.key)).toEqual(["礼盒","木梳"]);
    expect(draw(1,12).placed[0]!.untied).toBe(1);
    expect(draw(1,24).placed[0]!.open).toBe(1);
    expect(draw(1,76).placed[1]!.point.y).toBeGreaterThan(draw(1,40).placed[1]!.point.y);
    expect(world.cameras[1]!.name).toContain("木梳");
  });

  it("换视角不改变主机位遮挡判断；拖回同帧姿势相同",()=>{
    const {at,draw,draft,outline}=scene([giving]);
    const sample=at(0,48);
    sample.landmarks.push({id:"wall",name:"遮挡板",position:[0,1.2,1],size:[5,3,.09]});
    const before=JSON.stringify(sample);
    const render=(view:"camera"|"above")=>propGeometry(propPlan(draft,0),sample,outline.entities,16/9,2,view);
    const a=render("camera"), b=render("above");
    expect(b.sample.camera).not.toEqual(a.sample.camera);
    expect(a.projected).toEqual(b.projected);
    expect(a.issues.join(" ")).toContain("遮挡板");
    draw(0,82);
    expect(render("camera")).toEqual(a);
    expect(JSON.stringify(sample)).toBe(before);
  });

  it("同人不同手分持两物，手臂不换成对方的手",()=>{
    const chain:PropCue={name:"银表链",key:"表链",holderIn:"周芸",handIn:"右手",holderOut:"周芸",
      handOut:"右手",stateIn:"展开",stateOut:"展开"};
    const held:PropCue={...comb,holderIn:"周芸",handIn:"左臂",stateIn:"握住",handOut:"左臂"};
    const shot={...useComb,props:["银表链","发梳"],propCues:[chain,held],focus:"银表链",
      action:"收好发梳，展示表链",timing:timing([["周芸展开表链",1500]])};
    // The old opening still mentions a paper parcel. Warn on the conflict
    // without adding it to the explicitly supplied two-item inventory.
    const {draft,draw,review}=scene([shot]);
    const view=draw(0,60);
    expect(review).toContain("纸包 见于起落或动作文字，但未列入本镜持物清单");
    expect(propPlan(draft,0).direction).toBe("");
    const consistent={...shot,start:"周芸左臂夹着发梳，右手托着银表链",end:"周芸展示表链，左臂夹着发梳"};
    expect(propPlan({...draft,shots:[consistent]},0).direction).toContain("各件外观与持物关系分开保持");
    expect(view.placed.map(p=>p.item.kind)).toEqual(["chain","comb"]);
    expect(view.hands.join(" ")).toContain("周芸右手 → 表链");
    expect(view.hands.join(" ")).toContain("周芸左手 → 木梳");
    expect(view.placed[0]!.point.toArray()).not.toEqual(view.placed[1]!.point.toArray());
  });

  it("旧稿只在本地推算分句及未登记次物件，不把禁止动作或隐藏信息当作本拍动作",()=>{
    const old:WriterShot={...useComb,propCues:undefined,timing:undefined,props:["纸包"],focus:"纸包",
      action:"周芸解开棉绳，取出一把玳瑁梳，不要举到耳边",withhold:"银表链"};
    const {draft,review}=scene([old]);
    const before=JSON.stringify(draft);
    const p=propPlan(draft,0);
    expect(p.issues.join(" ")).toContain("示意");
    expect(p.items.some(c=>c.kind==="comb" && c.provisional)).toBe(true);
    expect(p.items.some(c=>c.kind==="chain")).toBe(false);
    expect(p.gestures.ear).toBeUndefined();
    expect(p.direction).toBe("");
    expect(review).not.toContain("按动作分句估时");
    expect(JSON.stringify(draft)).toBe(before);
  });

  it("同一只手同时拿两件、包装身份冲突及错误释放顺序分别提醒",()=>{
    const next={...useComb,propCues:[{...opened,handOut:"右手" as const},comb]};
    const draft:WriterDraft={round:2,analysis:[],art:[{name:"方礼盒",look:"青色"},{name:"纸包",look:"红色"}],
      shots:[{...giving,timing:timing([["青夏松手",300],["周芸接稳",1600]])},next]};
    expect(propPlan(draft,0).issues.join(" ")).toContain("先接稳再松开");
    expect(propPlan(draft,1).issues.join(" ")).toMatch(/两套定妆.*同时占用/u);
  });
});
