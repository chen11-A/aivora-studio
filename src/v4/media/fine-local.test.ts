import {expect,it} from "vitest";
import {estimateMotion} from "./fine-local";
import {solveFine} from "./fine-solver";
const track={frames:96,fps:24,width:1280,height:720,speechStart:8,speechEnd:39};
const tracks=[track,track];
function motion(first:number,end:number){
  const data=new Uint8Array(96*54*96);
  for(let t=first;t<end;t++)for(let y=30;y<48;y++)
    data.fill(160,(54*t+y)*96+32+t%20,(54*t+y)*96+48+t%20);
  return data;
}
it("本机对照随运动而动，不把静帧和未知声点当作对白动作",()=>{
  const early=estimateMotion(motion(38,60),tracks,"right");
  const late=estimateMotion(motion(47,89),tracks,"left");
  expect(early.choice.actionEnd).toBeLessThan(late.choice.actionEnd);
  expect(early.choice.reactionX).toBeLessThan(.5);
  expect(late.choice.reactionX).toBeGreaterThan(.5);
  expect(solveFine({tracks,choice:early.choice}).plan.audio).toHaveLength(2);
  expect(()=>estimateMotion(motion(0,0),tracks,"right")).toThrow(/画面变化/);
  expect(()=>estimateMotion(motion(38,80),[track,{...track,speechStart:null,speechEnd:null}],"right")).toThrow(/有声/);
});
