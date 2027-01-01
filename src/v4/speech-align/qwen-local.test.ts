import {describe,it,expect} from "vitest";
import {verifyExperimentalSpeech} from "./qwen-local";
const basis={language:"English" as const,expected:"A part.",sampleCount:16000,pcmSha256:"a".repeat(64),sourceSha256:"b".repeat(64),sourceInTick:120000,timelineStartTick:480000};
const good={language:"English",transcript:"A part.",sampleCount:16000,pcmSha256:"a".repeat(64),words:[{text:"A",start_time:.08,end_time:.16},{text:"part",start_time:.24,end_time:.8}]};
describe("experimental native recognition candidates",()=>{
 it("retains exact independent source offset and timeline offset",()=>expect(verifyExperimentalSpeech(good,basis).tokens[0]).toEqual({text:"A",sourceStartTick:139200,sourceEndTick:158400,timelineStartTick:499200,timelineEndTick:518400}));
 it("rejects wrong audio, language, script, no speech, joined English tokens and invalid timing",()=>{
  for(const bad of [{...good,pcmSha256:"b".repeat(64)},{...good,language:"Chinese"},{...good,transcript:"apart"},{...good,transcript:""},{...good,words:[]},{...good,words:[{text:"apart",start_time:.1,end_time:.3}]},{...good,words:[{text:"A",start_time:0,end_time:0}]},{...good,words:[...good.words,{text:"extra",start_time:.9,end_time:1.2}]}])expect(()=>verifyExperimentalSpeech(bad,basis)).toThrow();
 });
});
describe("Chinese derived words retain raw time evidence",()=>{
 const zh={...basis,language:"Chinese" as const,expected:"你好，世界！AI 2027。"};
 function sample(text:string,units:string[]){
  return {language:"Chinese",transcript:text,sampleCount:16000,pcmSha256:basis.pcmSha256,words:units.map((t,i)=>({text:t,start_time:i*.08,end_time:(i+1)*.08}))};
 }
 it("covers whole original units once, preserving punctuation-free word provenance and mixed English/numbers",()=>{
  const r=verifyExperimentalSpeech(sample(zh.expected,["你","好","世","界","AI","2027"]),zh);
  expect(r.tokens.map(t=>t.text)).toEqual(["你","好","世","界","AI","2027"]);
  expect(r.wordDerivation.kind).toBe("zh-character-derived");
  if(r.wordDerivation.kind!=="zh-character-derived")throw Error("expected derived words");
  expect(r.wordDerivation.words.map(w=>w.text)).toEqual(["你好","世界","AI","2027"]);
  expect(r.wordDerivation.words.flatMap(w=>r.tokens.slice(w.tokenStart,w.tokenEndExclusive).map(t=>t.text))).toEqual(r.tokens.map(t=>t.text));
  for(const w of r.wordDerivation.words){
   const first=r.tokens[w.tokenStart]!,last=r.tokens[w.tokenEndExclusive-1]!;
   expect([w.sourceStartTick,w.sourceEndTick,w.timelineStartTick,w.timelineEndTick]).toEqual([first.sourceStartTick,last.sourceEndTick,first.timelineStartTick,last.timelineEndTick]);
  }
 });
 it("does not invent a split when model unit crosses punctuation or word boundaries",()=>{
  const r=verifyExperimentalSpeech(sample("你好，世界！",["你","好世","界"]),{...zh,expected:"你好，世界！"});
  expect(r.wordDerivation.kind).toBe("unavailable");
  expect(r.tokens.map(t=>t.text)).toEqual(["你","好世","界"]);
 });
 it("refuses incomplete/overlapping units and keeps exact script protection",()=>{
  expect(()=>verifyExperimentalSpeech(sample("你好，世界！",["你","好","世"]),{...zh,expected:"你好，世界！"})).toThrow();
  const overlap=sample("你好，世界！",["你","好","世","界"]);overlap.words[1]!.start_time=.04;
  expect(()=>verifyExperimentalSpeech(overlap,{...zh,expected:"你好，世界！"})).toThrow();
  expect(()=>verifyExperimentalSpeech(sample("開放時間",["開","放","時","間"]),{...zh,expected:"开放时间"})).toThrow(/開放時間/);
 });
});
