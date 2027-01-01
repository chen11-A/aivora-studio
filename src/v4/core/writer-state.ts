import { createHash } from "node:crypto";
import { previewQuoteRepair, type QuoteRepair } from "../story/quote-repair";
import { canonicalJson, detached } from "./json";
import { changeScript, applyFilmCommand } from "./film-state";
import { applyStageCommand } from "./stage-state";
import type { ProjectContent } from "./types";
import { activeEntries, writerContext, writerPreview, type AdoptWriterDraft, type WriterEntry } from "../story/writer-session";
import { decodeWriter } from "../story/writers-room";
import type { TimelineDocument } from "../timeline";

export function applyWriterResult<T>(content:ProjectContent<T>,entry:WriterEntry){
  const w=content as unknown as ProjectContent<TimelineDocument>;
  const {round}=entry.result;
  if(entry.quoteRepair||!entry.responseId||!entry.requestId||!entry.model||!entry.bodyDigest||
    w.film.writers?.entries.some(e=>e.requestId===entry.requestId))throw Error("编剧回执重复或不完整。");
  const input=writerContext(w,{round,brief:entry.brief,targetSeconds:entry.targetSeconds},entry);
  if(input.sourceId!==entry.sourceId||input.episodeId!==entry.episodeId||input.parentId!==entry.parentId||
     input.input.stageNotes!==entry.stageNotes||input.projectBasis!==entry.projectBasis)throw Error("编剧原文、上轮结果或排练依据已变化。");
  if(!("invalid" in entry.result)) {
    const parsed=decodeWriter(round,input.input,entry.result);
    if (canonicalJson(parsed)!==canonicalJson(entry.result))throw Error("编剧回执无法按当前依据重建。");
  }
  (w.film.writers??={entries:[]}).entries.push(detached(entry));
}

export function repairWriterQuotes<T>(content:ProjectContent<T>,command:QuoteRepair){
  const w=content as unknown as ProjectContent<TimelineDocument>;
  const {entry,changes,updated}=previewQuoteRepair(w);
  if(command.requestId!==entry.requestId||command.responseId!==entry.responseId||
    canonicalJson(changes)!==canonicalJson(command.changes))throw Error("短引校正依据或原单已改变。");
  Object.assign(entry,detached(updated));
}

export function adoptWriterDraft<T>(content:ProjectContent<T>,command:AdoptWriterDraft) {
  const w=content as unknown as ProjectContent<TimelineDocument>;
  const entries=activeEntries(w), last=entries.at(-1), prior=entries.at(-2);
  if(command.planReviewed!==true||!last||!prior||command.reviewId!==last.requestId||command.draftId!==prior.requestId||
     last.parentId!==prior.requestId||!("pass" in last.result)||!last.result.pass||
     last.result.blockers.length||prior.result.round!==2||!("shots" in prior.result))
    throw Error("只有本稿终审通过且已核对调度后才可采用。");
  if(w.production.takeSelections.some(s=>s.locked))throw Error("有锁定镜头，不能切换整份拍摄稿。请另建作品或核对原版。");
  const reviewed=writerPreview(w,prior);
  if(!last.stageNotes||last.stageNotes!==[reviewed.layout.review,...reviewed.film.warnings].join("\n"))
    throw Error("调度与审稿时不同，请确认终审原稿。");
  if(command.stagingNotes!==undefined&&typeof command.stagingNotes!=="string")throw Error("无效的拍摄修订。");
  const notes=command.stagingNotes?.trim();
  const {film,layout}=notes?writerPreview(w,prior,notes):reviewed;
  if(!layout.worlds.length||
    layout.worlds.some(world=>w.stage.worlds.some(old=>old.sceneId===world.sceneId)))
    throw Error("调度与审稿时不同或会覆盖旧场景，已停止。");
  if(!changeScript(w,film.script,film.proposal.scriptRevision))throw Error("原文已是此稿。");
  applyFilmCommand(w,{type:"setFilmOutline",outline:film.outline});
  applyFilmCommand(w,{type:"addDirectorProposal",proposal:film.proposal});
  applyFilmCommand(w,{type:"adoptDirectorProposal",proposalId:film.proposal.id});
  for(const stage of layout.worlds)applyStageCommand(w,{type:"setSceneStage",stage,planReviewed:true});
  if(notes)w.film.writers!.staging={draftId:prior.requestId,reviewId:last.requestId,notes,notesSha256:createHash("sha256").update(notes,"utf8").digest("hex")};
  else delete w.film.writers!.staging;
}
