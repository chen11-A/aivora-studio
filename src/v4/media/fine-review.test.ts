import {it,expect,vi} from "vitest";
import {solveReviewed} from "./fine-review";
import {solveFine,ActionVoiceConflict} from "./fine-solver";
const current={width:1280,height:720,frames:96,fps:24,speechStart:8,speechEnd:47};
const tracks=[{...current,speechStart:15,speechEnd:42},current];
const images=[40,71].map(frame=>({source:1,frame,id:"s1-f"+frame}));
const choice={
  observations:images.map(i=>({frameId:i.id})),strategy:"reorder" as const,
  actionStart:8,actionEnd:40,dialogueStart:8,dialogueEnd:47,reactionStart:57,reactionEnd:82,
  actionX:.65,faceX:.62,reactionX:.22,objectY:.56,
};
const points=Array.from({length:96},(_,t)=>({t,x:.42,y:t<51?.8:.52,energy:t===54?2:t<60?1:.2}));
it("原建议遭拦截，实测与后续观察同时支持才重排，保留原声及连续展示",async()=>{
  expect(()=>solveFine({tracks,choice})).toThrow(ActionVoiceConflict);
  const {plan,notes}=await solveReviewed(tracks,choice,images,async()=>({points}));
  const [a,b]=plan.video.filter(v=>v.role==="action");
  expect(a!.start).toBe(42);
  expect(a!.end).toBe(b!.start);
  expect(b!.end).toBeGreaterThan(71);
  expect(plan.audio.map(a=>[a.start,a.end])).toEqual([[47,96],[0,47]]);
  expect(plan.video.at(-1)!.end-a!.start).toBeLessThanOrEqual(6);
  expect(plan.video.reduce((n,v)=>n+v.end-v.start,0)).toBe(96);
  expect(notes[0]).toContain("已拦截");
  expect(choice.actionStart).toBe(8);
});
it("缺少同源见证、静帧或一直不停，不猜动作",async()=>{
  for(const energy of [0,2])await expect(solveReviewed(tracks,choice,images,async()=>({
    points:points.map(p=>({...p,energy})),
  }))).rejects.toThrow(ActionVoiceConflict);
  await expect(solveReviewed(tracks,choice,[images[0]!,{...images[1]!,source:0}],async()=>({points})))
    .rejects.toThrow(ActionVoiceConflict);
});
it("不将保留、缺素材、越界和坏坐标转成本机重排",async()=>{
  const measure=vi.fn(async()=>({points}));
  for(const changes of [{strategy:"missing" as const},{actionStart:-1},{reactionX:1.2}])
    await expect(solveReviewed(tracks,{...choice,...changes},images,measure)).rejects.toThrow();
  expect((await solveReviewed(tracks,{...choice,strategy:"keep"},images,measure)).plan.video).toHaveLength(1);
  expect(measure).not.toHaveBeenCalled();
});
