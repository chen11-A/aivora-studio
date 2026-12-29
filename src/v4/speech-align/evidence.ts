import { z } from "zod";
import { TICKS_PER_SECOND,requireTick } from "../timeline/time";
export interface SpeechPlacement{
  readonly timelineStartTick:number;
  readonly clipDurationTick:number;
  /** Original source provenance; the actual uploaded WAV is already the selected clip. */
  readonly sourceInTick?:number;
}
export interface ExpectedTurn{readonly lineId:string;readonly characterId:string;readonly text:string}
export interface SpeechWord{
  readonly text:string;
  readonly startTick:number|null;
  readonly endTick:number|null;
  readonly clipStartTick:number|null;
  readonly clipEndTick:number|null;
  readonly sourceStartTick:number|null;
  readonly sourceEndTick:number|null;
  readonly speakerLabel:string|null;
  readonly languageCode:string|null;
  readonly confidence:null;
  readonly textByteRange:{readonly start:number;readonly end:number;readonly contentIndex:number}|null;
}
export interface SpeechSegment{
  readonly startTick:number;
  readonly endTick:number;
  readonly speakerLabel:string|null;
  readonly words:readonly SpeechWord[];
  readonly boundarySource:"grouped-provider-word-offsets";
}
export interface TranscriptComparison{
  readonly status:"exact"|"format-only"|"different"|"no-source"|"no-speech";
  readonly expectedText:string;
  readonly recognizedText:string;
  readonly speakerIdentity:"unverified";
}
export interface SpeechEvidence{
  readonly audioSha256:string;
  readonly placement:SpeechPlacement;
  readonly sampleRate:number;
  readonly sampleCount:number;
  readonly requestedModel:string;
  readonly returnedModel:string|null;
  readonly responseId:string;
  readonly transcript:string;
  readonly words:readonly SpeechWord[];
  readonly segments:readonly SpeechSegment[];
  readonly timingStatus:"word-evidence"|"partial"|"unavailable";
  readonly timingCoverage:"complete-text"|"partial-text"|"no-timing";
  readonly comparison:TranscriptComparison;
  readonly expectedTurns:readonly ExpectedTurn[];
  readonly diarizationRequested:boolean;
  readonly speakerIdentity:"unverified";
  readonly providerConfidence:null;
  readonly review:"unreviewed";
  readonly uncertainty:readonly string[];
}
const word=z.object({
  type:z.literal("word_info"), text:z.string().min(1), speaker:z.string().nullable().optional(),language_code:z.string().nullable().optional(),
  start_offset:z.string().optional(),end_offset:z.string().optional(),
  start_index:z.number().int().nonnegative().optional(),end_index:z.number().int().nonnegative().optional(),
});
const output=z.object({id:z.string().min(1),model:z.string().optional(),status:z.literal("completed"),steps:z.array(z.object({
  type:z.string(),content:z.array(z.object({type:z.string(),text:z.string().optional(),annotations:z.array(z.unknown()).optional()})).optional(),
}))});

const BILLION=1_000_000_000n;
function nanos(value:string):bigint{
  const m=/^(\d+)(?:\.(\d{1,9}))?s$/.exec(value);
  if(!m)throw new Error("ASR 时间偏移格式无效。");
  return BigInt(m[1]!)*BILLION+BigInt((m[2]??"").padEnd(9,"0"));
}
function quantize(value:bigint):number{
  const tick=Number((value*BigInt(TICKS_PER_SECOND)+BILLION/2n)/BILLION);
  if(!Number.isSafeInteger(tick))throw new Error("ASR 时间超出项目范围。");
  return tick;
}
function lexical(value:string):string{return value.normalize("NFKC").replace(/[\p{P}\p{Z}\s]/gu,"").toLowerCase();}
export function compareTranscript(expectedTurns:readonly ExpectedTurn[],transcript:string):TranscriptComparison{
  const expectedText=expectedTurns.map(t=>t.text).join(" ");
  const expected=expectedText.trim(),recognized=transcript.trim();
  const status=!recognized?"no-speech":!expected?"no-source":
    expected===recognized?"exact":lexical(expected)===lexical(recognized)?"format-only":"different";
  return {status,expectedText,recognizedText:transcript,speakerIdentity:"unverified"};
}
interface EvidenceBasis{
  audioSha256:string;sampleRate:number;sampleCount:number;placement:SpeechPlacement;expectedTurns:readonly ExpectedTurn[];
  diarizationRequested:boolean;requestedModel:string;
}
/** All time coordinates come exclusively from provider word_info. No time is
 * inferred from recognized text length, expected transcript, or speaker name. */
export function parseSpeechEvidence(raw:unknown,basis:EvidenceBasis):SpeechEvidence{
  const parsed=output.safeParse(raw);
  if(!parsed.success)throw new Error("ASR 响应未正常完成或格式无效。");
  const response=parsed.data;
  if(response.model&&response.model!==basis.requestedModel)throw new Error("ASR 返回模型与授权版本不符。");
  const placement=basis.placement;
  requireTick(placement.timelineStartTick,"音频时间线起点");
  requireTick(placement.clipDurationTick,"音频区间长");
  requireTick(placement.sourceInTick??0,"原声入点");
  if(!/^[a-f0-9]{64}$/.test(basis.audioSha256)||!Number.isSafeInteger(basis.sampleRate)||basis.sampleRate<=0||
     !Number.isSafeInteger(basis.sampleCount)||basis.sampleCount<=0||TICKS_PER_SECOND%basis.sampleRate!==0||
     basis.sampleCount*(TICKS_PER_SECOND/basis.sampleRate)!==placement.clipDurationTick)throw new Error("ASR 来源实际样本范围无效。");
  if(placement.clipDurationTick<=0||!Number.isSafeInteger(placement.timelineStartTick+placement.clipDurationTick)||
     !Number.isSafeInteger((placement.sourceInTick??0)+placement.clipDurationTick))throw new Error("音频时间范围无效。");
  const textBlocks=response.steps.filter(s=>s.type==="model_output").flatMap(s=>s.content??[])
    .filter(c=>c.type==="text"&&typeof c.text==="string");
  if(!textBlocks.length)throw new Error("ASR 响应没有正式识别文本。");
  const transcript=textBlocks.map(c=>c.text!).join("");
  const words:SpeechWord[]=[];
  let previousEnd=0n;
  const upper=BigInt(placement.clipDurationTick)*BILLION;
  textBlocks.forEach((content,contentIndex)=>{
    const utf8=Buffer.from(content.text!,"utf8");
    let byteEnd=0;
    for(const rawAnnotation of content.annotations??[]){
      if(!rawAnnotation||typeof rawAnnotation!=="object"||!("type" in rawAnnotation)||rawAnnotation.type!=="word_info")continue;
      const annotation=word.safeParse(rawAnnotation);
      if(!annotation.success)throw new Error("ASR 词标注结构无效。");
      const w=annotation.data;
      let byteRange:SpeechWord["textByteRange"]=null;
      if(w.start_index!==undefined||w.end_index!==undefined){
        if(w.start_index===undefined||w.end_index===undefined||w.start_index<byteEnd||w.end_index<=w.start_index||
            w.end_index>utf8.length||!utf8.subarray(w.start_index,w.end_index).equals(Buffer.from(w.text,"utf8")))throw new Error("ASR UTF-8 字节偏移与识别文本不符。");
        byteRange={start:w.start_index,end:w.end_index,contentIndex};byteEnd=w.end_index;
      }
      let startTick:number|null=null,endTick:number|null=null;
      if(w.start_offset!==undefined||w.end_offset!==undefined){
        if(w.start_offset===undefined||w.end_offset===undefined)throw new Error("ASR 只有一端词时间，不能用于对齐。");
        const start=nanos(w.start_offset),end=nanos(w.end_offset);
        if(start<previousEnd||end<=start||end*BigInt(TICKS_PER_SECOND)>upper)throw new Error("ASR 词时间重叠、逆序或超出已批准音频区间。");
        previousEnd=end;startTick=quantize(start);endTick=quantize(end);
        if(endTick<=startTick||endTick>placement.clipDurationTick)throw new Error("ASR 词区间无法在主时间基表达。");
      }
      words.push({text:w.text,speakerLabel:w.speaker?.trim()||null,languageCode:w.language_code?.trim()||null,
        clipStartTick:startTick,clipEndTick:endTick,startTick:startTick===null?null:placement.timelineStartTick+startTick,
        endTick:endTick===null?null:placement.timelineStartTick+endTick,
        sourceStartTick:startTick===null?null:(placement.sourceInTick??0)+startTick,sourceEndTick:endTick===null?null:(placement.sourceInTick??0)+endTick,
        confidence:null,textByteRange:byteRange});
    }
  });
  // Never fabricate timing for missing annotations or unannotated recognized words.
  const timed=words.filter(w=>w.startTick!==null);
  const complete=timed.length>0&&timed.length===words.length&&lexical(timed.map(w=>w.text).join(""))===lexical(transcript);
  const timingStatus=complete?"word-evidence":timed.length?"partial":"unavailable";
  const segments:SpeechSegment[]=[];
  let group:SpeechWord[]=[];
  function finish(){
    if(group.length){segments.push({startTick:group[0]!.startTick!,endTick:group[group.length-1]!.endTick!,
      speakerLabel:group[0]!.speakerLabel,words:[...group],boundarySource:"grouped-provider-word-offsets"});group=[];}
  }
  for(const w of words){
    if(w.startTick===null){finish();continue;}
    // Do not turn a long silence, missing timing, or speaker change into one timed
    // utterance. Group contiguous same-labelled words across at most 0.5 s silence.
    const prev=group[group.length-1];
    if(prev&&(prev.speakerLabel!==w.speakerLabel||w.startTick-prev.endTick!>TICKS_PER_SECOND/2))finish();
    group.push(w);
    if(!complete)finish(); // partial annotations never span missing recognized text
  }
  finish();
  const uncertainty=["供应商未提供可校准的词置信度；不能证明实际表演、字词或角色身份正确。"];
  if(timingStatus!=="word-evidence")uncertainty.push("返回词时间缺失或覆盖不完整；不得自动插值或逐词高亮未验证部分。");
  if(basis.diarizationRequested&&!words.some(w=>w.speakerLabel))uncertainty.push("本次未返回说话人标签。");
  return {audioSha256:basis.audioSha256,placement,sampleRate:basis.sampleRate,sampleCount:basis.sampleCount,
    requestedModel:basis.requestedModel,returnedModel:response.model??null,responseId:response.id,transcript,words,segments,
    timingStatus,timingCoverage:complete?"complete-text":timed.length?"partial-text":"no-timing",
    comparison:compareTranscript(basis.expectedTurns,transcript),expectedTurns:basis.expectedTurns,
    diarizationRequested:basis.diarizationRequested,speakerIdentity:"unverified",providerConfidence:null,review:"unreviewed",uncertainty};
}
