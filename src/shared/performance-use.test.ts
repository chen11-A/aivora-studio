import { expect, it } from "vitest";
import { contribution, recordEditEvidence } from "./performance-use";
import type { ActionAttempt } from "./types/candidate-video-review";
import type { DeliveryUsage } from "./types/delivery-usage";
const b:ActionAttempt = {id:"second",action:"抽信",start:1.75,contact:2,motion:2.25,end:3.5,
  outcome:"完成",pauseFrom:1.5,pauseChoice:"保留",note:"重夹后抽出"};
const clip:DeliveryUsage[number] = {shotId:"s",takeId:"v",hash:"a",from:0,to:4,rate:1,freeze:0,start:18.4,end:22.4,audio:null};
const master = recordEditEvidence("p",new Map(),0,[{startSec:18.4,endSec:22.4}],[],clip);
const span = (from:number,to:number) => ({source:"v",from,to,start:18.4+from,end:18.4+to});

it("does not splice slip and recovery evidence or credit a pause that was trimmed", () => {
  expect(contribution(b,[span(0,2),span(2.125,4)],master)).toBe("动作被截断");
  expect(contribution(b,[span(1.75,4)],master)).toBe("动作入片，停顿未完整保留");
  expect(contribution(b,[span(1.5,4)],master)).toBe("动作和停顿均入片");
  expect(contribution(b,[span(0,4)],clip)).toBe("范围待核");
});

it("removes transition handles and dark intervals from the attribution window", () => {
  const shots = [{startSec:18.4,endSec:22.4},{startSec:21.7,endSec:28}];
  const overlap = recordEditEvidence("p",new Map(),0,shots,[],clip);
  const black = recordEditEvidence("p",new Map(),0,shots.slice(0,1),[{start:21.8,end:22.6}],clip);
  for (const c of [overlap,black]) expect(contribution(b,[span(0,4)],c)).toBe("转场或裁点待核");
});
