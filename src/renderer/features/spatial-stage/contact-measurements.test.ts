import { describe, expect, it } from "vitest";
import { calibrationIdentity,contactBindingIssue, PageAlignmentSchema, type PagePoint as Point } from "@shared/spatial-calibration";
import type { ContactActionPlan } from "@shared/contact-action";
import { contactCheckpoints, contactProblems } from "./contact-motion";
import { comparePlate, suggestPage, type GreyFrame } from "./contact-corners";
import { guidedMotion, markedVisibility, motionReport, pageTransform, type ContactGuide } from "./contact-projection";

const page:Point[]=[[.1,.1],[.9,.1],[.9,.9],[.1,.9]];
function plate():GreyFrame {
  return {w:120,h:100,light:new Uint8Array(12000)};
}

describe("local book plane and motion",()=>{
  it("leaves blank and single-edge plates unknown and proposes a complete high-contrast rectangle",()=>{
    const a=plate();
    expect(suggestPage(a)).toBeNull();
    for(let y=0;y<a.h;y++) a.light.fill(200,120*y+60,120*y+120);
    expect(suggestPage(a)).toBeNull();
    const b=plate();
    for(let y=15;y<85;y++) b.light.fill(200,120*y+20,120*y+100);
    const box=suggestPage(b);
    expect(box?.page).toHaveLength(4);
    expect(box!.page[0]![0]).toBeCloseTo(20/120,1);
    expect(box!.page[2]![1]).toBeCloseTo(.85,1);
  });

  it("measures a protected region at its original location",()=>{
    const a=plate(),b=plate();
    b.light.fill(64,0,6000);
    expect(comparePlate(a,b,[[.2,.1],[.8,.4]])).toMatchObject({mean:64,changed:1});
    expect(comparePlate(a,b,[[.2,.6],[.8,.9]])).toMatchObject({mean:0,changed:0});
    expect(comparePlate(a,b,[[0,0],[.001,.001]])).toBeNull();
  });

  it("rejects folded pages and projects only continuous grips",()=>{
    const guide:ContactGuide={page,grip:[.7,.4],destination:[.5,.4],paper:page,retaining:[],joined:true,distanceCm:4};
    expect(pageTransform(page,[...page].reverse())).toBeNull();
    expect(guidedMotion({...guide,joined:false},page,page)).toBeNull();
    const warped=guidedMotion(guide,page,[[.2,.2],[.6,.2],[.6,.6],[.2,.6]]);
    expect(warped?.grip[0]).toBeCloseTo(.5);
    expect(warped?.destination[0]).toBeCloseTo(.4);
  });

  it("separates paper slipping from hand travel and a shifted book edge",()=>{
    const model={grip:[.7,.5] as Point,destination:[.4,.5] as Point,paper:page,retaining:[]};
    const start:Point[]=[[.7,.5],[.72,.55],[.78,.3],[.78,.7]];
    const result=motionReport(model,1,start,[[.4,.5],[.72,.55],[.88,.3],[.88,.7]]);
    expect(result?.ratio).toBeCloseTo(1);
    expect(result?.paperRatio).toBe(0);
    expect(result?.slip).toBeCloseTo(.3);
    expect(result?.edge).toBeCloseTo(.1);
    expect(motionReport(model,1,start,[[.9,.5]])?.ratio).toBeLessThan(0);
  });

  it("uses the page and the finger mask once, and rejects an image border posing as a page",()=>{
    const finger:Point[]=[[.2,.3],[.6,.3],[.6,.7],[.2,.7]];
    const result=markedVisibility(page,finger,[.3,.5],[.5,.2],[.5,.8]);
    expect(result).toEqual({visible:640,finger:384,hidden:1024,clipped:0,total:2048});
    expect(markedVisibility(page,finger,[.3,.5],[1,.2],[1,.8])).toBeNull();
    expect(markedVisibility(page,finger,[.7,.5],[.5,.2],[.5,.8])).toBeNull();
    expect(markedVisibility(page,[],[.3,.5],[.5,.2],[.5,.8])).toBeNull();
  });

  it("marks logical phase boundaries and reports reverse, unsupported and excessive movement",()=>{
    const plan:ContactActionPlan={source:"sheet",durationSec:4,relevant:true,insert:true,
      direction:"left",initialExposureCm:1.4,sleeveColor:0,gaps:[],steps:[
        {kind:"turn",startSec:0,endSec:1,text:"翻开"},
        {kind:"pinch",startSec:1,endSec:2,text:"夹住"},
        {kind:"pull",startSec:2,endSec:3.5,text:"抽半张",distanceCm:4.6},
        {kind:"hold",startSec:3.5,endSec:4,text:"停留"},
      ]};
    expect(contactCheckpoints(plan).map(s=>s.label)).toEqual(["露角","接触","夹持","跟手","半抽","停留"]);
    expect(contactProblems(plan)).toEqual([]);
    expect(contactProblems({...plan,steps:plan.steps.slice(2)}).join()).toContain("持续夹紧");
    for(const distanceCm of [-.1,11.9]) {
      expect(contactProblems({...plan,steps:plan.steps.map(s=>s.kind==="pull"?{...s,distanceCm}:s)}).join()).toContain("剩余纸长");
    }
  });

  it("restores local marks by digest without path or approval and rejects incomplete target checks",()=>{
    const point=PageAlignmentSchema.parse({
      shotId:"s",takeId:"take",mediaSha256:"a".repeat(64),basis:"b".repeat(64),phase:"夹紧",mirrored:true,
      stage:page,real:page,stageAspect:1.6,previewSec:2.1,sourceSec:50.5/24,preserveThrough:true,
      witnesses:[[.7,.4],[.75,.3],[.75,.7]],gripObserved:true,goalReview:{sha256:"f".repeat(64),sourcePaper:[.73,.4],
        travel:{aspect:9/16,from:[.7,.4],to:[.5,.4]},
        points:[[.5,.4],[.53,.4],[.75,.3],[.75,.7]],checked:true,path:"must-be-dropped"},
    });
    expect(calibrationIdentity(point)).not.toContain("must-be-dropped");
    expect(contactBindingIssue(point,51,"left",2.1)).toBeNull();
    const old={...point,goalReview:{...point.goalReview!,travel:undefined}};
    expect(contactBindingIssue(old,51,"left",2.1)).toContain("旧标定");
    expect(contactBindingIssue({...point,witnesses:[[.7,.4]]},51,"left",2.1)).toContain("压页");
    const issue=(points:typeof point.witnesses)=>contactBindingIssue({
      ...point,goalReview:{...point.goalReview!,points}
    },51,"left",2.1);
    expect(issue([[.5,.4],[.729,.4],[.75,.3],[.75,.7]])).toContain("抽向");
    expect(issue([[.5,.4],[.64,.4],[.75,.3],[.75,.7]])).toContain("手纸位移");
    expect(issue([[.5,.4],[.53,.4],[.95,.3],[.95,.7]])).toContain("压边漂移");
    expect(issue([[.8,.4],[.83,.4],[.75,.3],[.75,.7]])).toContain("抽向");
    expect(issue([[.5,.5],[.53,.5],[.75,.3],[.75,.7]])).toContain("偏离");
    const changed={...point,goalReview:{...point.goalReview!,checked:false,sha256:"0".repeat(64)}};
    expect(calibrationIdentity(point)).not.toEqual(calibrationIdentity(changed));
    expect(contactBindingIssue(changed,51,"left",2.1)).toContain("目标图");
    expect(contactBindingIssue({...point,gripObserved:false},51,"left",2.1)).toContain("接触");
  });
});
