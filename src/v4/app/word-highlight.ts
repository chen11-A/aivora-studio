import type {ProjectRepository,ProjectSnapshot} from "../core";
import type {StoredSpeechEvidence} from "../core/speech-state";
import {compileTimeline,isRetimed,ticksPerFrame,type TimelineDocument,type RenderPlan} from "../timeline";
import {compileSubtitles,type SubtitleDocument,type SubtitlePlan,type SubtitleCue,type WordHighlight,type WordHighlightApproval} from "../subtitles";

type Snapshot=ProjectSnapshot<TimelineDocument>;
export const activeSubtitleDocument=(snapshot:Snapshot)=>snapshot.production.subtitleDocuments.find(item=>item.episodeId===snapshot.production.activeEpisodeId)?.document;
export const hasWordHighlights=(snapshot:Snapshot)=>!!activeSubtitleDocument(snapshot)?.wordHighlightApprovals?.some(item=>item.language===activeSubtitleDocument(snapshot)?.language);

/** Require exact human text, one bound complete cue, real word timestamps and
 * provider byte ranges. Whitespace/punctuation outside words remains plain,
 * never assigned invented time. No speaker identity is inferred. */
export function wordHighlightCandidate(record:StoredSpeechEvidence,doc:SubtitleDocument,compiled:SubtitlePlan,plan:RenderPlan):{cue:SubtitleCue;words:WordHighlight[]} {
  const {binding,result}=record,evidence=result.evidence;
  if(record.status!=="current"||result.kind!=="candidate"||binding.language!==doc.language)throw new Error("语音证据或语种已变化");
  if(!plan.audioSpans.some(span=>span.clipId===binding.audioClipId&&span.gain>0))throw new Error("对应的实际配音已静音；保留普通字幕。");
  const variant=doc.lines.find(line=>line.id===binding.lineId)?.variants.find(item=>item.language===binding.language);
  if(!variant||!variant.manual||variant.text!==binding.variantText||evidence.transcript!==variant.text||evidence.comparison.status!=="exact")throw new Error("实际识别文字未与人工字幕完全一致");
  if(evidence.timingStatus!=="word-evidence"||evidence.timingCoverage!=="complete-text"||!evidence.words.length)throw new Error("词时间覆盖不完整");
  const cues=compiled.cues.filter(cue=>cue.lineId===binding.lineId);
  const cue=cues[0];
  if(cues.length!==1||!cue||cue.text!==variant.text||cue.startTick!==binding.cueStartTick||cue.endTick!==binding.cueEndTick||compiled.issues.some(issue=>issue.lineId===binding.lineId&&issue.severity==="error"))throw new Error("原字幕卡点已变化");
  if(plan.videoSpans.some(span=>isRetimed(span.retime)&&cue.startTick<span.timelineEndTick&&cue.endTick>span.timelineStartTick))throw new Error("变速或定格字幕需要重新复核");
  const speaker=evidence.words[0]?.speakerLabel;
  if(!speaker||evidence.words.some(word=>word.speakerLabel!==speaker))throw new Error("缺少一致的识别说话人标签");
  const bytes=Buffer.from(variant.text,"utf8"),period=ticksPerFrame(compiled.frameRate);
  if(/[{}\\\r]/u.test(variant.text)||period<2400)throw new Error("当前文字或画面帧率不支持精确 ASS 逐词高亮");
  const plainGap=(start:number,end:number)=>/^[\p{P}\p{Z}\s]*$/u.test(bytes.subarray(start,end).toString("utf8"));
  let priorByte=0,priorTick=cue.startTick;
  const words:WordHighlight[]=[];
  for(const word of evidence.words){
    const range=word.textByteRange,start=word.startTick,end=word.endTick;
    if(!range||range.contentIndex!==0||range.start<priorByte||range.end<=range.start||range.end>bytes.length||!plainGap(priorByte,range.start)||!bytes.subarray(range.start,range.end).equals(Buffer.from(word.text,"utf8")))throw new Error("缺少可核实的完整 UTF-8 词到字幕文字映射");
    if(start===null||end===null||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<priorTick||end<=start||end>cue.endTick||Math.ceil(start/period)>=Math.ceil(end/period))throw new Error("词时间未落入完整字幕区间或不足一个可见帧");
    const textStart=bytes.subarray(0,range.start).toString("utf8").length,textEnd=bytes.subarray(0,range.end).toString("utf8").length;
    if(variant.text.slice(textStart,textEnd)!==word.text)throw new Error("词文字边界不能精确表示");
    words.push({startTick:start,endTick:end,textStart,textEnd});priorTick=end;priorByte=range.end;
  }
  if(!plainGap(priorByte,bytes.length))throw new Error("存在未对齐的字幕文字");
  return {cue,words};
}

export function prepareWordHighlights(doc:SubtitleDocument,compiled:SubtitlePlan,plan:RenderPlan,records:readonly StoredSpeechEvidence[]=[]):{plan:SubtitlePlan;notes:string[]} {
  const notes:string[]=[];
  const cues=compiled.cues.map(cue=>({...cue}));
  for(const approval of doc.wordHighlightApprovals??[]){
    if(approval.language!==doc.language)continue;
    try{
      const record=records.find(item=>item.recordId===approval.recordId);
      if(!record||record.binding.bindingId!==approval.bindingId||record.binding.lineId!==approval.lineId||record.binding.expectedTurns[0]?.characterId!==approval.characterId)throw new Error("审批的原声或角色依据缺失");
      const highlighted=wordHighlightCandidate(record,doc,compiled,plan);
      const index=cues.findIndex(cue=>cue.lineId===highlighted.cue.lineId&&cue.clipId===highlighted.cue.clipId&&cue.startTick===highlighted.cue.startTick);
      if(index<0)throw new Error("原字幕区间已改变");
      cues[index]={...cues[index]!,wordHighlights:highlighted.words};
    }catch(error){notes.push(`逐词高亮回退普通字幕（${doc.lines.find(line=>line.id===approval.lineId)?.sourceText.slice(0,32)??"历史字幕"}）：${error instanceof Error?error.message:String(error)}`);}
  }
  return {plan:{...compiled,cues},notes};
}

export function updateWordHighlightApproval(repo:ProjectRepository<TimelineDocument>,snapshot:Snapshot,selection:
 {kind:"approve";recordId:string;characterId:string}|{kind:"clear";lineId:string;language:string}):SubtitleDocument {
  const doc=activeSubtitleDocument(snapshot);
  if(!doc)throw new Error("当前分集没有字幕文档。");
  let approval:WordHighlightApproval|undefined;
  let lineId:string,language:string;
  if(selection.kind==="approve"){
    const record=repo.listSpeechEvidence().find(item=>item.recordId===selection.recordId&&item.binding.episodeId===snapshot.production.activeEpisodeId);
    if(!record||record.binding.expectedTurns[0]?.characterId!==selection.characterId||!snapshot.film.outline?.entities.some(entity=>entity.kind==="character"&&entity.id===selection.characterId))throw new Error("请明确确认当前字幕原文角色。");
    const plan=compileTimeline(snapshot.timeline);wordHighlightCandidate(record,doc,compileSubtitles(doc,plan),plan);
    approval={lineId:record.binding.lineId,language:record.binding.language,recordId:record.recordId,bindingId:record.binding.bindingId,characterId:selection.characterId};
    ({lineId,language}=approval);
  }else({lineId,language}=selection);
  return {...doc,wordHighlightApprovals:[...(doc.wordHighlightApprovals??[]).filter(item=>item.lineId!==lineId||item.language!==language),...(approval?[approval]:[])]};
}
