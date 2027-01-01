import { stagedDraft } from "./staging-notes";
import { canonicalJson } from "../core/json";
import type { ProjectContent } from "../core/types";
import { roomLayout } from "../stage/room-layout";
import type { TimelineDocument } from "../timeline";
import { writerFilm, type WriterInput, type WriterRound, type WriterDraft, type WriterReview } from "./writers-room";

type Work = ProjectContent<TimelineDocument>;
export type WriterEntry = {
  quoteRepair?: { original:{round:WriterRound; invalid:string; received:unknown}; changes:import("./quote-repair").CitationChange[] };
  requestId: string; responseId: string; model: string; bodyDigest: string; createdAt: number;
  sourceId: string; episodeId: string; brief:string; targetSeconds:number; parentId: string | null;
  projectBasis:string; stageNotes?: string;
  result: WriterDraft | WriterReview | {round: WriterRound; invalid: string; received: unknown};
};
export type AdoptWriterDraft = {type:"adoptWriterDraft"; reviewId:string; draftId:string; planReviewed:true; stagingNotes?:string};
export type WriterRequest = {brief:string; targetSeconds:number; round:WriterRound};
export const writerBasis=(w:Work) => canonicalJson({id:w.project.id,source:w.film.scriptRevision,
  intent:w.project.intent,episode:w.production.activeEpisodeId ?? w.episodes[0]?.id,
  rate:w.timeline.frameRate,width:w.timeline.width,height:w.timeline.height});

export function activeEntries(w:Work) {
  const basis=writerBasis(w);
  return (w.film.writers?.entries ?? []).filter(e=>e.projectBasis===basis);
}
export function writerPreview(w:Work,entry:WriterEntry,notes?:string) {
  if(!("shots" in entry.result))throw Error("尚无可排练的拍摄稿。");
  if(notes!==undefined&&typeof notes!=="string")throw Error("调度修订格式有误。");
  const draft=notes?.trim()?stagedDraft(entry.result,notes):entry.result;
  let next=0;
  const scriptRevision="draft-"+entry.requestId;
  const {frameRate,width,height}=w.timeline;
  const film=writerFilm(draft,{scriptRevision,frameRate,episodeId:entry.episodeId,archive:w.film.outline,
    targetSeconds:entry.targetSeconds,id:()=>scriptRevision+"-"+(++next)});
  if(notes?.trim()){
    const original=writerFilm(entry.result,{scriptRevision,frameRate,episodeId:entry.episodeId,targetSeconds:entry.targetSeconds,id:()=>scriptRevision+"-"+(++next)}).proposal;
    if(film.proposal.shots.length!==original.shots.length||film.proposal.shots.some((shot,i)=>
      shot.durationTick!==original.shots[i]!.durationTick))
      throw Error("调度改变了原镜时长，请只调整机位、动作与道具。");
  }
  const input={outline:film.outline,proposal:film.proposal,frameRate,width,height};
  return {film,draft,input,layout:roomLayout(input,draft)};
}

function rejection(entries:WriterEntry[]) {
  const last=entries.at(-1);
  if (!last || !("pass" in last.result) || last.result.pass) return;
  const first=entries[0], prior=entries.at(-2);
  if (!prior || prior.requestId!==last.parentId || prior.result.round!==2 || !("shots" in prior.result) ||
      !first || first.result.round!==1 || !("shots" in first.result) || !last.result.blockers.length ||
      entries.some((entry,i)=>entry.parentId!==(entries[i-1]?.requestId??null) ||
        entry.episodeId!==last.episodeId || entry.sourceId!==last.sourceId ||
        entry.brief!==last.brief || entry.targetSeconds!==last.targetSeconds))
    throw Error("退回意见与待修稿、原始改编要求无法对应，不能重修。");
  const earlier=entries.slice(1,-1).flatMap(e=>"blockers" in e.result?e.result.blockers:[]);
  return {
    first, prior, review:last.result,
    // Keep earlier cautions distinct from unresolved findings in the latest cut.
    priorRisks:[...new Set([...first.result.analysis.slice(0,6), ...earlier.slice(-6)])],
  };
}

/** stored is for receipt replay and citation recovery only. Newly prepared jobs
 * always use the most recent reviewed draft, even on pre-upgrade projects. */
export function writerContext(w:Work,request:WriterRequest,stored?:Pick<WriterEntry,"stageNotes">) {
  const {round,brief,targetSeconds}=request;
  const source=w.project.scriptText;
  const episodeId=w.production.activeEpisodeId ?? w.episodes[0]?.id;
  if(!episodeId||!source.trim()||source.length>60000||typeof brief!=="string"||!brief.trim()||brief.length>1600||
    !Number.isInteger(targetSeconds)||targetSeconds<6||targetSeconds>90||![1,2,3].includes(round))
    throw Error("请先保存 1 至 60000 字原文，填写拍摄要求和 6 至 90 秒的目标时长。长篇请先选段。");
  const entries=activeEntries(w), last=entries.at(-1);
  if(last&&"invalid" in last.result)throw Error("上一单需先核对，不能自动续写。");
  const retry=rejection(entries);
  if((!last&&round!==1)||(last&&round!==(retry?2:last.result.round+1)))
    throw Error("需要按顺序完成两稿和终审，已返回的步骤不会再次发送。");
  if(last&&(brief!==last.brief||targetSeconds!==last.targetSeconds))
    throw Error("本轮的拍摄要求或时长发生变化，禁止沿用其他版本。");
  const input:WriterInput={source,brief,targetSeconds};
  if (last) {
    let prior=retry?.prior??last;
    // Historical rewrites were grounded on draft one. Reconstruct only when
    // the entire archived preview and all original rejection notes still match.
    const legacy="上版未通过，结合以下终审反馈重新修订第一稿。";
    if(retry && stored?.stageNotes?.includes(legacy)) {
      const {layout,film}=writerPreview(w,retry.first);
      const notes=[layout.review,...film.warnings,legacy,...retry.review.blockers].join("\n");
      if(stored.stageNotes===notes) prior=retry.first;
    }
    if (!("shots" in prior.result))throw Error("缺少上轮导出的完整拍摄稿。");
    input.previous=prior.result;
    const {layout,film}=writerPreview(w,prior);
    const notes=[layout.review,...film.warnings];
    if(retry){
      if(prior===retry.first) notes.push(legacy,...retry.review.blockers);
      else {
        input.revision={analysis:retry.review.analysis,blockers:retry.review.blockers,priorRisks:retry.priorRisks};
        notes.push("按最近被退回的完整拍摄稿重修。",...retry.review.blockers);
      }
    }
    input.stageNotes=notes.join("\n");
  }
  return {input,sourceId:w.film.scriptRevision,episodeId,parentId:last?.requestId??null,projectBasis:writerBasis(w)};
}
