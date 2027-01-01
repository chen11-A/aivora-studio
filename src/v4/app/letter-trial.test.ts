import {expect,it} from "vitest";
import {trialPlan} from "./letter-trial";
import type {LetterResponse} from "./letter-motion";

const source:LetterResponse={
  kind:"letterMotion",projectId:"p",revision:7,clipId:"letter",shotId:"pull",takeId:"t",assetId:"a",
  sourceInTick:240000,sourceOutTick:1440000,first:24,last:143,sha256:"a".repeat(64),
  fps:24,width:1280,height:720,
  motion:{status:"measured",start:71,stable:101,from:244,to:60,startRange:[70,72],stableRange:[100,102],holdFrames:19},
  rehearsal:{startSec:4.28,stopSec:5},comparisonNote:"",observeSec:[],
};
const span={clipId:"letter",assetId:"a",sourceInTick:240000,sourceOutTick:1440000,outputFrames:150};
const rate={num:30,den:1};
it("requires a separate main-pull decision, preserves the ambiguous departure and rejects late or missing marks",()=>{
  const alt:LetterResponse={...source,candidateTakeId:source.takeId,rehearsal:{...source.rehearsal!,touchSec:1.35},
    motion:{status:"unknown",reason:"起动不明"},
    mainPull:{status:"measured",from:210,to:45,start:75,stable:102,holdFrames:18,earlyFrame:41,driftPx:7,
      startRange:[75,75],stableRange:[101,103]}};
  expect(()=>trialPlan(alt,rate,span,{touchFrame:34})).toThrow();
  for(const touchFrame of [undefined,65,66])
    expect(()=>trialPlan(alt,rate,span,{touchFrame,useMainPull:true})).toThrow();
  const result=trialPlan(alt,rate,span,{touchFrame:34,useMainPull:true,waitForStable:true});
  expect(result.mapping).toMatchObject({touch:{source:10,output:11},sourceStart:75,sourceStable:103,outputStart:99,outputStable:120});
  expect(alt.motion.status).toBe("unknown");
  expect(()=>trialPlan({...alt,motion:source.motion},rate,span,{touchFrame:34,useMainPull:true})).toThrow();
});
it("maps the actual cropped source to the first project frame on or after the rehearsal beats",()=>{
  const trial=trialPlan(source,rate,span);
  expect(trial.mapping).toMatchObject({first:24,last:143,sourceStart:71,sourceStable:101,outputStart:99,outputStable:120,outputFrames:150});
  expect(trial.speeds[1]).toBeCloseTo(30/24/(21/30));
  for (const changes of [{revision:8},{assetId:"b",takeId:"other"},{sha256:"c".repeat(64)},{rehearsal:{startSec:4.2,stopSec:5}}])
    expect(trialPlan({...source,...changes},rate,{...span,assetId:changes.assetId??span.assetId}).basis).not.toBe(trial.basis);
});
it("rejects missing observation or rehearsal, stale selection, invalid timing and excessive speed",()=>{
  for (const patch of [{rehearsal:undefined},{motion:{status:"unknown" as const,reason:"遮挡"}},
    {rehearsal:{startSec:4.9,stopSec:5}},{rehearsal:{startSec:4,stopSec:3}},{rehearsal:{startSec:4,stopSec:7}}])
    expect(()=>trialPlan({...source,...patch},rate,span)).toThrow();
  expect(()=>trialPlan(source,rate,{...span,sourceInTick:0})).toThrow("裁点");
});

it("uses an original frame for contact, preserves the measured range and distinguishes the two trial approvals",()=>{
  const report={...source,rehearsal:{...source.rehearsal!,touchSec:1.35}};
  const a=trialPlan(report,rate,span),b=trialPlan(report,rate,span,{touchFrame:36,waitForStable:true});
  expect(a.mapping.sourceStable).toBe(101);
  expect(b.mapping).toMatchObject({touch:{source:12,output:11},sourceStable:102,outputStable:120});
  expect(a.basis).not.toEqual(b.basis);
  for(const touchFrame of [0,24,95,99,30.3,NaN])expect(()=>trialPlan(report,rate,span,{touchFrame})).toThrow();
  expect(()=>trialPlan(source,rate,span,{touchFrame:36})).toThrow();
});

it("allows an explicit earlier approach cut only inside the original window and before contact",()=>{
  const report={...source,rehearsal:{...source.rehearsal!,touchSec:1.35}};
  const base={touchFrame:36,waitForStable:true};
  const original=trialPlan(report,rate,span,base);
  const alt=trialPlan(report,rate,span,{...base,entryFrame:31});
  expect(alt.mapping).toEqual({...original.mapping,leadInOffset:7});
  expect(alt.basis).not.toBe(original.basis);
  expect(alt.speeds[0]).toBeCloseTo((5/24)/(11/30));
  expect(alt.speeds.slice(1)).toEqual(original.speeds.slice(1));
  expect(trialPlan(report,rate,span,{...base,entryFrame:24})).toEqual(original);
  for(const entryFrame of [23,36,37,30.5,NaN,Infinity])
    expect(()=>trialPlan(report,rate,span,{...base,entryFrame})).toThrow("试剪入点");
  expect(()=>trialPlan(report,rate,span,{entryFrame:30})).toThrow("试剪入点");
  expect(()=>trialPlan(report,rate,span,{...base,entryFrame:32})).toThrow("0.5");
});
