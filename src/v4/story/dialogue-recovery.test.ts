import { it,expect } from "vitest";
import { withoutSpokenEcho, previewQuoteRepair } from "./quote-repair";
import { writerContext, writerPreview, type WriterEntry } from "./writer-session";
import type { Snapshot } from "../app/contracts";

it("keeps a speaker's sole line and both actions; refuses loose paraphrases and ambiguous performance",()=>{
  const cast=["吉姆","德拉"];
  const line="我把表卖了，为了你的梳子。";
  const action="吉姆叹息微笑：『我把表卖了，为了你的梳子』，两人相拥，收好礼物。";
  expect(withoutSpokenEcho(action,"吉姆",line,cast)).toBe("吉姆叹息微笑，两人相拥，收好礼物。");
  for(const v of [action.replace("吉姆","德拉"),action.replace("卖了","丢了"),action.replace("叹息","否认"),
    action.replace("叹息","看着德拉"),action.replace("相拥","相拥，德拉：“好”")])
    expect(withoutSpokenEcho(v,"吉姆",line,cast)).toBe(v);
});

it("replays a refused receipt through all writer and film checks; no speaker substitution or edits to the raw reply",()=>{
  const source="He sold the watch.";
  const w={revision:1,project:{id:"home",scriptText:source},episodes:[{id:"one"}],production:{},
    timeline:{width:640,height:360,frameRate:{num:30,den:1}},film:{writers:{entries:[]},scriptRevision:"raw"}} as unknown as Snapshot;
  const {input,...basis}=writerContext(w,{brief:"礼物",targetSeconds:6,round:1});
  const shot={title:"告知",location:"家",cast:["吉姆","德拉"],props:[],framing:"medium" as const,camera:"正面",focus:"吉姆",
    action:"吉姆叹息微笑：『我把表卖了，为了你的梳子』，两人相拥，收好礼物。",speaker:"吉姆",line:"我把表卖了，为了你的梳子。",
    start:"两人对视",end:"彼此相拥",holderIn:"",holderOut:"",reveal:"卖表",withhold:"",seconds:6,sourceQuote:"sold the watch"};
  const raw={round:1 as const,shots:[shot],analysis:["交代前情"]};
  const entry:WriterEntry={...basis,brief:input.brief,targetSeconds:6,requestId:"q",responseId:"r",bodyDigest:"h",createdAt:1,model:"text",
    result:{round:1,invalid:"显式原文台词须按说话人逐句完整覆盖，不能并句、重复或改成动作。",received:raw}};
  w.film.writers!.entries.push(entry);
  expect(()=>writerPreview(w,{...entry,result:raw})).toThrow("显式原文台词");
  const {updated,changes}=previewQuoteRepair(w);
  expect(changes).toHaveLength(1);
  expect(updated.quoteRepair?.original).toEqual(entry.result);
  const {film}=writerPreview(w,updated);
  expect(film.script).toBe("吉姆叹息微笑，两人相拥，收好礼物。吉姆：“我把表卖了，为了你的梳子。”");
  expect(film.proposal.shots[0]?.lines).toHaveLength(1);
  shot.sourceQuote="no match";
  expect(()=>previewQuoteRepair(w)).toThrow();
});
