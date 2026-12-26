import { expect, it } from "vitest";
import { reviewContext } from "../../shared/candidate-review-context";
import type { Shot, Take } from "../../shared/types/domain";
import { performanceBrief } from "./production-performance";

it("brings reviewed excerpts to the sheet without clearing a failed take or assigning an order", () => {
  const shot = {id:"s",episodeId:"e",durationSec:4,visualPrompt:"取纸",performanceSheet:{
    profile:"hand_object_contact",keepConstraints:["禁止提前：落款"],beats:[{order:1,action:"抽到一半",timeRange:"0–4"}],
    allowedChanges:[{summary:"允许停顿"}]}} as Shot;
  const take = {id:"t",shotId:"s",kind:"video",versionNumber:2,mediaPath:"assets/a.mp4",
    mediaSha256:"f".repeat(64),durationSec:4} as Take;
  const {stamp} = reviewContext({projectId:"p",shot,take});
  take.candidateReview = { revision:2, projectId:"p", episodeId:"e", shotId:"s", takeId:take.id,
    mediaSha256:take.mediaSha256!,blocked:true,verdict:{stamp,marks:["fail"],checkedAt:"",screening:"",
      note:"末尾错字",attempts:[{id:"k",action:"抽信",start:1,contact:1.1,motion:1.5,end:2,
        outcome:"完成",pauseChoice:"待比较",note:"已夹住",localUse:{from:1,to:2.5}}]}};
  const brief = performanceBrief("p",shot,[take],null);
  expect(brief.fixed).toEqual(["禁止提前：落款"]);
  expect(brief.choices).toEqual(["允许停顿"]);
  expect(brief.gaps).toHaveLength(1);
  expect(brief.sources[0]).toContain("仅另批范围");
  expect(performanceBrief("p",{...shot,visualPrompt:"仅露角"},[take],null).sources).toEqual([]);
  expect(performanceBrief("p",shot,[take],take).sources).toEqual([]);
});
