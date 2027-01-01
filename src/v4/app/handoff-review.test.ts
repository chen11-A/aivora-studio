import {expect,it} from "vitest";
import {fineSchema,parseFine} from "./fine-vision";
import {reviewedDraft} from "./handoff-review";

const track={width:1280,height:720,frames:96,fps:24,speechStart:21};
const images=[0,40,57,71,88].map((frame,i)=>({
  source:i===0?0:1,id:i?"s1-f"+frame:"s0-f0",frame,
  bytes:Buffer.alloc(1),mimeType:"image/jpeg" as const,sha256:""
}));
const observations=images.map(({id})=>({frameId:id,fact:"核对"}));
const transfer={contact:"s1-f40",supported:"s1-f57",risk:"s1-f71",listener:"s1-f88",
  detailX:.62,detailY:.7,listenerX:.3,listenerY:.3,riskDescription:"物件轮廓改变"};
const opinion={strategy:"keep",continuity:"接住",issue:"亮物",edit:"切反应",unresolved:"手别",
  actionStart:0,actionEnd:0,reactionStart:0,reactionEnd:0,dialogueStart:0,dialogueEnd:0,
  reactionX:0,faceX:0,actionX:0,objectY:0,observations,transfer};
it("新交接格式保留原始意见，不能向旧单追加字段",()=>{
  const fixture={images,tracks:[]};
  expect(fineSchema(images.map(i=>i.id),images.slice(1).map(i=>i.id)).required).toContain("transfer");
  expect(parseFine(opinion,fixture,true)).toEqual(opinion);
  expect(parseFine({...opinion,transfer:null},fixture,true).transfer).toBeNull();
  expect(()=>parseFine(opinion,fixture)).toThrow();
  expect(()=>parseFine({...opinion,transfer:{...transfer,listenerY:3}},fixture,true)).toThrow();
  expect(()=>parseFine({...opinion,transfer:{...transfer,filter:"untrusted"}},fixture,true)).toThrow();
});
it("GPT 托住帧必须来自本镜观察，疑点与交接重叠时不隐藏交接",()=>{
  expect(reviewedDraft(track,transfer,observations,images,66)).toMatchObject({
    protectFrom:40,protectTo:58,revealEnd:21,reactionStart:61,riskFrom:66});
  for(const invalid of [{contact:"s0-f0"},{risk:"s1-f51"},{listener:"s1-f40"},{supported:"s1-f40"}])
    expect(()=>reviewedDraft(track,{...transfer,...invalid},observations,images)).toThrow();
  expect(()=>reviewedDraft(track,transfer,observations.slice(0,3),images)).toThrow();
  expect(()=>reviewedDraft(track,transfer,observations,images,57)).toThrow();
});
