import type { ProjectContent } from "../core/types";
import type { TimelineDocument } from "../timeline";
import { activeEntries, writerContext, writerPreview, type WriterEntry } from "./writer-session";
import { decodeWriter } from "./writers-room";

export type CitationChange = { shot:number; before:string; exact:string; offset:number; field?:"action" };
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

const dialogueError = "显式原文台词须按说话人逐句完整覆盖";
export const recoverableText = (error:string) => error.includes("短引无法定位") || error.includes(dialogueError);

// Only a leading performance cue by the named speaker, followed by one
// verbatim copy of the structured line. Never delete another actor's words.
export function withoutSpokenEcho(action:string,speaker:string,line:string,cast:unknown):string {
  if(!speaker || !line || !Array.isArray(cast)||!cast.includes(speaker)||!action.startsWith(speaker))return action;
  const found=/^([\p{L}·]{1,16})[：:](?:『([^『』]+)』|“([^“”]+)”|「([^「」]+)」|"([^"]+)")([，,。；;].*|)$/u.exec(action);
  if(!found||found[1]===speaker||cast.some(c=>typeof c==="string"&&c!==speaker&&found[1]!.includes(c)))return action;
  const duplicate=found[2]??found[3]??found[4]??found[5];
  if(!duplicate || (line!==duplicate && line!==duplicate+"。") || /[：:「」『』“”"]/u.test(found[6]!))return action;
  const verb=found[1]!.slice(speaker.length);
  if(!/^(?:轻轻|轻声|低声|大声|小声|高声|叹息|叹气|含泪|微笑|笑|苦笑|点头|说|开口|说道|回答|问|道)+$/u.test(verb))return action;
  return found[1]+(found[6]||"。");
}

export function previewQuoteRepair(w:ProjectContent<TimelineDocument>) {
  const entry=activeEntries(w).at(-1);
  if(!entry||!("invalid" in entry.result)||entry.result.round===3||entry.quoteRepair||
    !recoverableText(entry.result.invalid))throw Error("没有可校正的引文。");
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
    if(original.invalid.includes(dialogueError)){
      if(!("action" in shot)||typeof shot.action!=="string"||!("speaker" in shot)||typeof shot.speaker!=="string"||
        !("line" in shot)||typeof shot.line!=="string"||!("cast" in shot))return shot;
      const exact=withoutSpokenEcho(shot.action,shot.speaker,shot.line,shot.cast);
      if(exact===shot.action)return shot;
      changes.push({shot:i+1,before:shot.action,exact,offset:0,field:"action"});
      return {...shot,action:exact};
    }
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
