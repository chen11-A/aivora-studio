import {describe,it,expect} from "vitest";
import {reviewActionText,validateFilmOutline,type FilmOutline,type FilmBeat} from "./index";

const source="她去门边找钥匙。口袋是空的。她只好翻窗出去。";
const empty={unextractedRanges:[],unlocatedBeatIds:[]};
const outline=(beats:FilmBeat[]):FilmOutline=>({id:"outline",scriptRevision:"rev",
  scenes:[{id:"s",episodeId:"e",title:"场次"}],entities:[{id:"a",kind:"character",name:"甲"}],beats});
const action=(id:string,text:string,sourceStart:number,sourceEnd:number):FilmBeat=>({id,sceneId:"s",kind:"action",text,sourceStart,sourceEnd});
describe("literal action excerpt diagnostics, not narrative approval",()=>{
 it("distinguishes actual extracted offset ranges from broad quote coverage",()=>{
  const truncated=outline([action("a",source.slice(0,8),0,22)]);
  expect(()=>validateFilmOutline(truncated,source)).not.toThrow(); // intentional: contextual ranges remain legal
  expect(reviewActionText(truncated,source)).toEqual({unextractedRanges:[{start:8,end:22}],unlocatedBeatIds:[]});
  expect(()=>validateFilmOutline(outline([action("a",source.slice(0,8),0,8)]),source)).toThrow("遗漏原文末尾");
  for(const beats of [
   [action("a",source,0,22)],
   [action("a",source.slice(0,8),0,8),action("b",source.slice(8,14),8,14),action("c",source.slice(14),14,22)],
   [action("a",source.slice(0,8),0,22),action("b",source.slice(8,14),0,22),action("c",source.slice(14),0,22)],
  ]){
   const complete=outline(beats);validateFilmOutline(complete,source);
   expect(reviewActionText(complete,source)).toEqual(empty);
  }
 });
 it("does not invent unique offsets for repeated or paraphrased action text",()=>{
  const repeated="她走了。她走了。",wide=outline([action("r","她走了。",0,repeated.length)]);
  validateFilmOutline(wide,repeated);
  expect(reviewActionText(wide,repeated)).toEqual({unextractedRanges:[],unlocatedBeatIds:["r"]});
  const exact=outline([action("a","她走了。",0,4),action("b","她走了。",4,8)]);
  validateFilmOutline(exact,repeated);expect(reviewActionText(exact,repeated)).toEqual(empty);
  const paraphrase=outline([action("p","她找钥匙未果，从窗出去。",0,22)]);
  validateFilmOutline(paraphrase,source);
  expect(reviewActionText(paraphrase,source)).toEqual({unextractedRanges:[],unlocatedBeatIds:["p"]});
 });
 it("keeps background and whitespace contextual, and never counts dialogue prefixes as missing action",()=>{
  const raw="  暗夜，她走了。\n",b=outline([action("a","她走了。",0,raw.length)]);
  validateFilmOutline(b,raw);
  expect(reviewActionText(b,raw)).toEqual({unextractedRanges:[{start:2,end:5}],unlocatedBeatIds:[]});
  const original="甲：走吧。\n她走了。";
  const spoken={...action("line","走吧。",0,5),kind:"dialogue" as const,speakerId:"a"};
  const disjoint=outline([spoken,action("walk","她走了。",6,10)]);
  validateFilmOutline(disjoint,original);expect(reviewActionText(disjoint,original)).toEqual(empty);
  const wide=outline([spoken,action("walk","她走了。",0,10)]);
  validateFilmOutline(wide,original);expect(reviewActionText(wide,original)).toEqual(empty);
  expect(()=>validateFilmOutline(outline([action("walk","她走了。",0,10)]),original)).toThrow("逐句保留");
  expect(()=>validateFilmOutline(outline([spoken,{...spoken,id:"again"},action("walk","她走了。",0,10)]),original)).toThrow("重复");
 });
 it("returns exact UTF-16 offsets across non-Chinese and supplementary characters",()=>{
  const raw="😀 she stopped.  then left.";
  const b=outline([action("a","she stopped.",0,raw.length)]);
  validateFilmOutline(b,raw);
  const value=reviewActionText(b,raw);
  expect(value.unextractedRanges.map(r=>raw.slice(r.start,r.end))).toEqual(["😀","then left."]);
 });
});
