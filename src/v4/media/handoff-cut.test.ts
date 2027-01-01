import {describe,expect,it} from "vitest";
import {frameBox,planHandoff} from "./handoff-cut";
import {movementDraft} from "./handoff-signal";
const track={width:1280,height:720,fps:24,frames:96,speechStart:21};
const d={revealEnd:21,reactionStart:61,protectFrom:24,protectTo:60,riskFrom:66,
  detail:frameBox(track,.5,.58,.74),listener:frameBox(track,.625,.25,.3)};
describe("原声不动的接物试剪",()=>{
  it("动作全幅、末尾本镜反应，时间与原片一致",()=>{
    const {plan}=planHandoff(track,d);
    expect(plan.audio).toEqual([{source:1,start:0,end:96}]);
    expect(plan.video).toEqual([{source:1,start:0,end:21,role:"action",crop:d.detail},
      {source:1,start:21,end:61,role:"dialogue"},{source:1,start:61,end:96,role:"reaction",crop:d.listener}]);
    expect(planHandoff(track,{...d,revealEnd:0}).plan.video).toHaveLength(2);
    expect(planHandoff(track,{...d,reactionStart:96,riskFrom:null}).plan.video).toHaveLength(2);
  });
  it("保护区、风险帧、尺寸、整数帧和白名单限制",()=>{
    for(const change of [{protectTo:62},{protectFrom:19},{protectTo:20},{riskFrom:60},{riskFrom:96},
      {revealEnd:2},{reactionStart:57},{revealEnd:21.25},{vf:"scale"},{listener:{...d.listener,x:800}},
      {detail:{...d.detail,width:320,height:180}},{detail:{...d.detail,width:639}}])
      expect(()=>planHandoff(track,{...d,...change})).toThrow();
    expect(()=>planHandoff({...track,height:1080},d)).toThrow();
  });
  it("暗片、全幅闪变、无声、疑点早于运动停止时不臆造交接",()=>{
    const data=new Uint8Array(320*180*96);
    const screen=()=>movementDraft(data,track,{receiver:"left",item:"手链"});
    expect(screen().draft).toBeUndefined();
    data.fill(255,320*180*30,320*180*31);
    expect(screen().notes.join("")).toContain("变光");
    data.fill(0);
    for(let t=60;t<67;t++)data[t*320*180+320*125+140]=235;
    expect(screen().draft).toBeUndefined();
    for(let t=21;t<56;t++)for(let y=110;y<150;y++)
      data.fill(t%4<2?150:30,t*320*180+y*320+125,t*320*180+y*320+175);
    expect(screen().draft).toBeUndefined();
    data.fill(0,320*180*41,320*180*60);
    const result=screen();
    expect(result.draft).toMatchObject({revealEnd:21,reactionStart:55,riskFrom:60});
    expect(movementDraft(data,{...track,speechStart:null},{receiver:"right",item:"手链"}).draft).toBeUndefined();
    expect(movementDraft(data,track,{receiver:"right",item:"手链"}).draft?.listener.x).toBeGreaterThan(0);
  });
});
