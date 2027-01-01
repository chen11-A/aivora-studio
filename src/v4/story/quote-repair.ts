import type { ProjectContent } from "../core/types";
import type { TimelineDocument } from "../timeline";
import { activeEntries, writerContext, writerPreview, type WriterEntry } from "./writer-session";
import { decodeWriter } from "./writers-room";

export type CitationChange = { shot:number; before:string; exact:string; offset:number };
export type QuoteRepair = { type:"repairWriterQuotes"; requestId:string; responseId:string; changes:CitationChange[] };

// Restrict to typography. No fuzzy search, translation, dropped punctuation or omitted words.
function indexed(s:string) {
  let flat="";
  const pos:number[]=[];
  for(let i=0;i<s.length;i++){
    const c=s[i]!;
    if(/\s/u.test(c)&&flat.endsWith(" "))continue;
    pos.push(i);
    flat+=/\s/u.test(c)?" ":/[‘’“”"']/u.test(c)?'"':/[A-Z]/u.test(c)?c.toLowerCase():c;
  }
  pos.push(s.length);
  return {flat,pos};
}
export function locateCitation(source:string,quote:string) {
  if(!quote.trim()||quote.length>480)throw Error("原句为空或过长。");
  if(source.includes(quote))return {exact:quote,offset:source.indexOf(quote)};
  const {flat,pos}=indexed(source),needle=indexed(quote).flat;
  const i=flat.indexOf(needle);
  if(i<0||flat.indexOf(needle,i+1)>=0)throw Error("无法唯一对应原句，请核对原始返回。");
  const offset=pos[i]!,end=pos[i+needle.length]!;
  if(/[\p{L}\p{N}]/u.test(needle[0]!)&&/[\p{L}\p{N}]/u.test(source[offset-1]??"")||
    /[\p{L}\p{N}]/u.test(needle.at(-1)!)&&/[\p{L}\p{N}]/u.test(source[end]??""))
    throw Error("短引位于另一单词内部，请核对原始返回。");
  return {exact:source.slice(offset,end),offset};
}

export function previewQuoteRepair(w:ProjectContent<TimelineDocument>) {
  const entry=activeEntries(w).at(-1);
  if(!entry||!("invalid" in entry.result)||entry.result.round===3||entry.quoteRepair||
    !entry.result.invalid.includes("短引无法定位"))throw Error("没有可校正的引文。");
  const original=entry.result, raw=original.received;
  const before={...w,film:{...w.film,writers:{...w.film.writers,
    entries:w.film.writers!.entries.filter(e=>e!==entry)}}};
  const ctx=writerContext(before,{brief:entry.brief,targetSeconds:entry.targetSeconds,round:original.round},entry);
  if(ctx.projectBasis!==entry.projectBasis||ctx.input.stageNotes!==entry.stageNotes||ctx.parentId!==entry.parentId||
    ctx.sourceId!==entry.sourceId||ctx.episodeId!==entry.episodeId)throw Error("稿件依据改变，请重新核对。");
  if(!raw||typeof raw!=="object"||!("shots" in raw)||!Array.isArray(raw.shots)||raw.shots.length>48)
    throw Error("没有可复核的逐镜引文。");
  const changes:CitationChange[]=[];
  const shots=raw.shots.map((shot:unknown,i:number)=>{
    if(!shot||typeof shot!=="object"||!("sourceQuote" in shot)||typeof shot.sourceQuote!=="string")
      throw Error("缺少短引。");
    const before=shot.sourceQuote;
    const found=locateCitation(ctx.input.source,before.trim());
    if(found.exact!==before)changes.push({shot:i+1,before,...found});
    return {...shot,sourceQuote:found.exact};
  });
  if(!changes.length)throw Error("没有可校正的差异。");
  const result=decodeWriter(entry.result.round,ctx.input,{...raw,shots});
  const updated:WriterEntry={...entry,quoteRepair:{original,changes},result};
  writerPreview(before,updated);
  return {entry,changes,updated};
}
