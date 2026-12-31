import type { FilmOutline } from "./types";

type Range = { start: number; end: number };
export type ActionTextReview = {
  /** Non-blank quoted action ranges not literally extracted by any located beat text.
   * These may be background/context, not necessarily missing dramatic facts. */
  unextractedRanges: Range[];
  /** Authored paraphrases or repeated excerpts cannot be uniquely located. */
  unlocatedBeatIds: string[];
};

function union(ranges: Range[]): Range[] {
  const merged: Range[] = [];
  for (const r of ranges.sort((a,b)=>a.start-b.start||a.end-b.end)) {
    const last=merged.at(-1);
    if(last&&r.start<=last.end)last.end=Math.max(last.end,r.end);
    else merged.push({...r});
  }
  return merged;
}

/** A literal-offset diagnostic only, not semantic coverage, story validation or
 * a new adoption gate. Evidence ranges are contextual. Several action excerpts
 * may legitimately share a wide quote; an authored paraphrase is also allowed. */
export function reviewActionText(outline:Pick<FilmOutline,"beats">,source:string):ActionTextReview {
  const contexts:Range[]=[],located:Range[]=[],excluded:Range[]=[];
  const unlocatedBeatIds:string[]=[];
  for(const beat of outline.beats){
    const {sourceStart:start,sourceEnd:end}=beat;
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<=start||end>source.length)continue;
    // Dialogue has its own exact line/speaker contract. Do not mistake a
    // dialogue label or its quoted context for an unextracted action.
    if(beat.kind!=="action"){excluded.push({start,end});continue;}
    const quote=source.slice(start,end),at=beat.text.trim()?quote.indexOf(beat.text):-1;
    if(at<0||quote.indexOf(beat.text,at+1)!==-1){
      unlocatedBeatIds.push(beat.id);
      excluded.push({start,end}); // do not claim literal gaps for an ambiguous or paraphrased range
      continue;
    }
    contexts.push({start,end});
    located.push({start:start+at,end:start+at+beat.text.length});
  }
  const accounted=union([...located,...excluded]),unextractedRanges:Range[]=[];
  const add=(start:number,end:number)=>{
    const part=source.slice(start,end);
    if(!part.trim())return;
    unextractedRanges.push({start:start+part.length-part.trimStart().length,end:start+part.trimEnd().length});
  };
  let j=0;
  for(const context of union(contexts)){
    let cursor=context.start;
    while(j<accounted.length&&accounted[j]!.end<=cursor)j++;
    for(let k=j;k<accounted.length&&accounted[k]!.start<context.end;k++){
      const range=accounted[k]!;
      if(range.start>cursor)add(cursor,range.start);
      cursor=Math.max(cursor,range.end);
      if(cursor>=context.end)break;
    }
    if(cursor<context.end)add(cursor,context.end);
  }
  return {unextractedRanges,unlocatedBeatIds};
}
