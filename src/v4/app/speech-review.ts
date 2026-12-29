import {compileTimeline} from "../timeline";
import {compileSubtitles} from "../subtitles";
import {activeSubtitleDocument,wordHighlightCandidate} from "./word-highlight";
import type { ProjectRepository } from "../core";
import type { SpeechCueSuggestion,StoredSpeechEvidence } from "../core/speech-state";
import type { TimelineDocument } from "../timeline";
import type { SpeechEvidence,SpeechWord } from "../speech-align/evidence";

export interface SpeechReviewRecord {
  recordId:string; lineId:string; language:string; status:"current"|"stale";
  createdAt:string; sourceText:string; variantText:string;
  characterId:string; voiceAssetId:string; voiceSha256:string;
  model:string; transcript:string;
  timingStatus:SpeechEvidence["timingStatus"];
  timingCoverage:SpeechEvidence["timingCoverage"];
  comparison:SpeechEvidence["comparison"]["status"];
  words:readonly (Pick<SpeechWord,"text"|"startTick"|"endTick"|"speakerLabel">&{segmentIndex:number|null})[];
  uncertainty:readonly string[];
  highlight:{eligible:boolean;approved:boolean;reason?:string};
}
export interface SpeechReviewSelection {recordId:string;wordIndexes:number[];characterId:string;lineId?:string}
function summarize(record:StoredSpeechEvidence,highlight:SpeechReviewRecord["highlight"]):SpeechReviewRecord {
  const {binding,result}=record, evidence=result.evidence;
  return {recordId:record.recordId,lineId:binding.lineId,language:binding.language,status:record.status,
    createdAt:record.createdAt,sourceText:binding.sourceText,variantText:binding.variantText,
    characterId:binding.expectedTurns[0]?.characterId??"",voiceAssetId:binding.voiceAssetId,voiceSha256:binding.voiceSha256,
    model:evidence.returnedModel??evidence.requestedModel,transcript:evidence.transcript,timingStatus:evidence.timingStatus,
    timingCoverage:evidence.timingCoverage,comparison:evidence.comparison.status,
    words:evidence.words.map(({text,startTick,endTick,speakerLabel})=>{
      const segmentIndex=evidence.segments.findIndex(segment=>segment.words.some(word=>word.text===text&&word.startTick===startTick&&word.endTick===endTick&&word.speakerLabel===speakerLabel));
      return {text,startTick,endTick,speakerLabel,segmentIndex:segmentIndex<0?null:segmentIndex};
    }),uncertainty:evidence.uncertainty,highlight};
}
// Scope persisted evidence to the currently opened project, active episode and optional line.
// Return only review values, never ledger rows, credentials, request payloads, or audio bytes.
export function listSpeechReview(repo:ProjectRepository<TimelineDocument>,lineId?:string):SpeechReviewRecord[] {
  const snapshot=repo.snapshot(),episodeId=snapshot.production.activeEpisodeId,doc=activeSubtitleDocument(snapshot);
  const plan=compileTimeline(snapshot.timeline),compiled=doc?compileSubtitles(doc,plan):undefined;
  return repo.listSpeechEvidence().filter(record=>record.binding.episodeId===episodeId&&
    (lineId===undefined||record.binding.lineId===lineId)).map(record=>{
      const approved=!!doc?.wordHighlightApprovals?.some(item=>item.recordId===record.recordId&&item.bindingId===record.binding.bindingId);
      try{if(!doc||!compiled)throw new Error("当前没有字幕文档");wordHighlightCandidate(record,doc,compiled,plan);return summarize(record,{eligible:true,approved});}
      catch(error){return summarize(record,{eligible:false,approved,reason:error instanceof Error?error.message:String(error)});}
    });
}
export function suggestSpeechReview(repo:ProjectRepository<TimelineDocument>,selection:SpeechReviewSelection):SpeechCueSuggestion {
  if(!listSpeechReview(repo,selection.lineId).some(item=>item.recordId===selection.recordId&&item.status==="current"))
    throw new Error("请选择当前分集、当前字幕的有效语音证据；历史证据仅供查看。");
  return repo.suggestStoredSpeechCue(selection.recordId,{wordIndexes:selection.wordIndexes,characterId:selection.characterId});
}
