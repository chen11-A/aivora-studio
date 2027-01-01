import {randomUUID} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {it,expect} from "vitest";
import {createProject,openProject} from "./repository";
import type {TimelineDocument} from "../timeline";
import {activeEntries,writerContext,type WriterEntry} from "../story/writer-session";
import {previewQuoteRepair} from "../story/quote-repair";
import {roomDirection} from "../stage/room-direction";
import {decodeWriter,writerJob} from "../story/writers-room";

it("从小说到独立的二稿终审，整批采用与重开撤销都保留原文及前两轮记录",()=>{
  const root=mkdtempSync(join(tmpdir(),"v4-writer-")),source="Her hands cradled a mug. She put it down.";
  let repo=createProject<TimelineDocument>(root,{title:"新剧",scriptText:source,episodes:[{id:"one",title:"第一集"}],
    timeline:{version:1,width:640,height:360,audioMode:"native",frameRate:{num:30,den:1},tracks:[{id:"main",kind:"video",clips:[]}]}});
  const brief="改编原作",targetSeconds=7;
  const first={title:"捧杯",location:"房间",cast:["小雨"],props:["杯子"],framing:"wide",camera:"向窗",focus:"小雨",
    action:"她捧着杯子。",speaker:"",line:"",start:"双手捧杯",end:"仍在手中",holderIn:"小雨",holderOut:"小雨",
    reveal:"握杯",withhold:"",seconds:3,sourceQuote:"cradled a mug"};
  const second={...first,title:"放下",framing:"close",action:"小雨放下杯子。",focus:"杯子",reveal:"不再握杯",
    holderOut:"桌面",end:"杯在桌上",seconds:4,sourceQuote:"She put it down."};
  const adopt={type:"adoptWriterDraft" as const,reviewId:"r3",draftId:"r2",planReviewed:true as const};
  const apply=()=>repo.execute({command:adopt,operationId:randomUUID(),expectedRevision:repo.snapshot().revision});
  try{
    expect(apply).toThrow();
    for(const round of [1,2,3] as const){
      const snapshot=repo.snapshot(),{input,...basis}=writerContext(snapshot,{round,brief,targetSeconds});
      const job=writerJob(round,input);
      if(round!==1)expect(input.stageNotes).toBeTruthy();
      if(round===3)expect(job.prompt).not.toContain("内部分析");
      const result=decodeWriter(round,input,round===3?{round,analysis:["可拍"],pass:true,blockers:[]}:
        {round,analysis:["内部分析"],shots:[first,second],art:[{name:"杯子",look:"搪瓷白杯"}]});
      const entry:WriterEntry={...basis,requestId:"r"+round,responseId:"resp"+round,bodyDigest:"digest",model:"model",
        brief,targetSeconds,createdAt:1,result,...(input.stageNotes?{stageNotes:input.stageNotes}:{})};
      if(round===1&&"shots" in result) {
        const received={...result,shots:[first,{...second,sourceQuote:"she put it down."}]};
        expect(()=>decodeWriter(round,input,received)).toThrow("短引无法定位");
        const invalid={round,invalid:"短引无法定位到原文。",received};
        const run=(changes:ReturnType<typeof previewQuoteRepair>["changes"])=>repo.execute({
          command:{type:"repairWriterQuotes",requestId:entry.requestId,responseId:entry.responseId,changes},
          operationId:randomUUID(),expectedRevision:repo.snapshot().revision});
        repo.execute({command:{type:"recordWriterResult",entry:{...entry,result:invalid}},expectedRevision:snapshot.revision,operationId:randomUUID()});
        const {changes}=previewQuoteRepair(repo.snapshot());
        expect(()=>run([])).toThrow();
        run(changes);
        const corrected=activeEntries(repo.snapshot())[0]!;
        expect(corrected.quoteRepair?.original).toEqual(invalid);
        expect(corrected.result).toEqual(result);
        expect(()=>run(changes)).toThrow();
        repo.undo(repo.snapshot().revision,randomUUID());
        expect(activeEntries(repo.snapshot())[0]?.result).toEqual(invalid);
        repo.redo(repo.snapshot().revision,randomUUID());
      }else repo.execute({command:{type:"recordWriterResult",entry},expectedRevision:snapshot.revision,operationId:randomUUID()});
      expect(()=>writerContext(repo.snapshot(),{round,brief,targetSeconds})).toThrow();
      if(round<3)expect(apply).toThrow();
    }
    expect(()=>repo.execute({command:{...adopt,draftId:"r1"},expectedRevision:repo.snapshot().revision,operationId:randomUUID()})).toThrow();
    apply();
    const now=repo.snapshot();
    expect(now.film.scriptSources[0]?.text).toBe(source);
    expect(now.film.outline?.beats).toHaveLength(2);
    expect(now.stage.worlds).toHaveLength(1);
    expect(roomDirection(now,now.film.proposals[0]!.shots[0]!)).toContain("构图");
    repo.close();repo=openProject<TimelineDocument>(root);
    repo.undo(now.revision,randomUUID());
    expect(repo.snapshot().stage.worlds).toHaveLength(0);
    expect(activeEntries(repo.snapshot())).toHaveLength(3);
    expect(repo.snapshot().project.scriptText).toBe(source);
    repo.redo(repo.snapshot().revision,randomUUID());
    expect(repo.snapshot().stage).toEqual(now.stage);
  }finally{repo.close();rmSync(root,{recursive:true,force:true});}
});
