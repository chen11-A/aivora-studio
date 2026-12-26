import { expect, it } from "vitest";
import { atFrame, inkFrame, inkTimeline, readingWindow, type InkKey } from "./paper-ink";
const k:InkKey={frame:51,corners:[[0,0],[1,0],[1,1],[0,1]],mask:[[0,0],[.25,0],[.25,.4],[0,.4]],
  page:[[.8,0],[.8,1]],reveal:0};
const keys=[k,{...k,frame:78,reveal:100},{...k,frame:95,reveal:100}];
it("shows a moving left strip, clips both finger and page",()=>{
  const t=new Uint8Array(512*256).fill(255);
  expect(inkFrame(k,t,100,100).some(Boolean)).toBe(false);
  const m=atFrame(keys,65)!;
  const p=inkFrame(m,t,100,100);
  expect(p[1010]).toBe(0); expect(p[1050]).toBe(255); expect(p[1090]).toBe(0);
  for(let i=0;i<t.length;i++) if(i%512<320)t[i]=0;
  expect(inkFrame(m,t,100,100).some(Boolean)).toBe(false);
  expect(inkFrame(keys[1]!,t,100,100)[1070]).toBe(255);
});
it("holds duration, original endpoints and protected prefix",()=>{
  const a=inkTimeline(keys,96,62);
  expect(a.slice(0,52)).toEqual(Array.from({length:52},(_,i)=>i));
  expect(a[62]).toBe(78);expect(a[95]).toBe(95);
  expect(a.length).toBe(96);expect(a.every((v,i)=>!i||v>=a[i-1]!)).toBe(true);
  expect(readingWindow(keys,96,"读信").frames).toBe(18);
  expect(inkTimeline(keys,96)).toEqual(Array.from({length:96},(_,i)=>i));
});
it("refuses inconsistent tracks or timing",()=>{
  expect(()=>inkTimeline(keys,96,53)).toThrow();
  expect(()=>atFrame([k,{...k,frame:60,page:undefined}],55)).toThrow();
  expect(()=>inkFrame({...k,page:[[0,1],[0,0]]},new Uint8Array(512*256),10,10)).toThrow();
});
