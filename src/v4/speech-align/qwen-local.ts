import {createHash} from "node:crypto";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {isAbsolute,join} from "node:path";
import {z} from "zod";
import {TICKS_PER_SECOND,type TimelineDocument} from "../timeline";
import {checkAbort,fingerprint,LOCAL_INPUT_OPTIONS,runMediaBuffer,runMedia} from "../media/process";
import {SpeechAuditionSession} from "../app/speech-audition";
import type {SpeechAuditionSelection} from "../app/speech-audition-contract";
import type {Snapshot} from "../app/contracts";
import type {ProjectRepository} from "../core";
import type {MediaTools} from "../media";
import {randomUUID} from "node:crypto";
const lexical=(s:string,language? :string)=>{const n=s.normalize("NFKC").toLowerCase();return language==="English"?n.split(/\s+/u).map(t=>t.replace(/[^\p{L}\p{N}]/gu,"")).filter(Boolean).join(" "):n.replace(/[^\p{L}\p{N}]/gu,"");};
type TimedUnit={text:string;sourceStartTick:number;sourceEndTick:number;timelineStartTick:number;timelineEndTick:number};
type DerivedWord=TimedUnit&{tokenStart:number;tokenEndExclusive:number};
type WordDerivation={kind:"zh-character-derived";words:DerivedWord[]}|{kind:"unavailable";reason:string}|{kind:"english-model-units"};
export type ExperimentalSpeechResult={method:"qwen-native-experimental";transcript:string;language:string;pcmSha256:string;sourceSha256:string;sourceInTick:number;clipDurationTick:number;timelineStartTick:number;tokens:TimedUnit[];wordDerivation:WordDerivation};
/** Only aggregate whole contiguous verified units; never assign intra-unit times.
 * Segmenter boundaries are local ICU dictionary results, not a model's word boundary prediction. */
function deriveChineseWords(transcript:string,tokens:TimedUnit[]):WordDerivation{
 const unavailable:WordDerivation={kind:"unavailable",reason:"无法完整对应分词与模型原始单位，保留原始字/单位时间；无逐词证据。"};
 if(typeof Intl.Segmenter!=="function"||Intl.Segmenter.supportedLocalesOf(["zh"]).length!==1)return unavailable;
 const segments=new Intl.Segmenter("zh",{granularity:"word"}).segment(transcript);
 let cursor=0;
 const words:DerivedWord[]=[];
 for(const segment of segments){
  const target=lexical(segment.segment);
  if(!target)continue; // punctuation/space never gets a timestamp
  if(!segment.isWordLike)return unavailable;
  const tokenStart=cursor;
  let observed="";
  while(observed!==target&&cursor<tokens.length){
   const next=lexical(tokens[cursor]!.text);
   if(!next)return unavailable;
   observed+=next;
   if(!target.startsWith(observed))return unavailable; // crosses a word boundary: cannot split a unit
   cursor++;
  }
  if(observed!==target||cursor===tokenStart)return unavailable;
  const first=tokens[tokenStart]!,last=tokens[cursor-1]!;
  words.push({text:segment.segment,tokenStart,tokenEndExclusive:cursor,sourceStartTick:first.sourceStartTick,sourceEndTick:last.sourceEndTick,timelineStartTick:first.timelineStartTick,timelineEndTick:last.timelineEndTick});
 }
 return cursor===tokens.length&&words.length?{kind:"zh-character-derived",words}:unavailable;
}
const response=z.object({language:z.string().nullable(),transcript:z.string().max(4096),sampleCount:z.number().int().positive(),pcmSha256:z.string().regex(/^[0-9a-f]{64}$/),words:z.array(z.object({text:z.string().min(1),start_time:z.number().finite().nonnegative(),end_time:z.number().finite().positive()})).max(512)});
export function verifyExperimentalSpeech(raw:unknown,basis:{language:"Chinese"|"English";expected:string;sampleCount:number;pcmSha256:string;sourceSha256:string;sourceInTick:number;timelineStartTick:number}):ExperimentalSpeechResult{
 const r=response.parse(raw);
 if(r.language!==basis.language||r.sampleCount!==basis.sampleCount||r.pcmSha256!==basis.pcmSha256||!lexical(r.transcript,basis.language)||lexical(r.transcript,basis.language)!==lexical(basis.expected,basis.language)||!r.words.length)throw Error(`实际识别：${r.transcript||"（空）"} [${r.language??"未知语种"}]；无法核验与已保存原文一致并生成有效时间候选（包括书写字形差异）。`);
 const duration=basis.sampleCount*(TICKS_PER_SECOND/16000);
 let previous=0;
 const tokens=r.words.map(w=>{
  const start=w.start_time*TICKS_PER_SECOND,end=w.end_time*TICKS_PER_SECOND;
  const a=Math.round(start),b=Math.round(end);
  if(Math.abs(start-a)>1e-6||Math.abs(end-b)>1e-6||a<previous||b<=a||b>duration||!lexical(w.text))throw Error("模型返回词时间无效。");
  previous=b;
  return {text:w.text,sourceStartTick:basis.sourceInTick+a,sourceEndTick:basis.sourceInTick+b,timelineStartTick:basis.timelineStartTick+a,timelineEndTick:basis.timelineStartTick+b};
 });
 if(lexical(tokens.map(t=>t.text).join(" "),basis.language)!==lexical(r.transcript,basis.language))throw Error("词时间未覆盖实际识别文字。");
 return {method:"qwen-native-experimental",transcript:r.transcript,language:r.language,pcmSha256:r.pcmSha256,sourceSha256:basis.sourceSha256,clipDurationTick:duration,sourceInTick:basis.sourceInTick,timelineStartTick:basis.timelineStartTick,tokens,wordDerivation:basis.language==="Chinese"?deriveChineseWords(r.transcript,tokens):{kind:"english-model-units"}};
}
/** Explicit opt-in through a locally provisioned, trusted runtime. No renderer-selected executable or model path. */
export async function runExperimentalSpeech(repo:ProjectRepository<TimelineDocument>,snapshot:Snapshot,selection:Exclude<SpeechAuditionSelection,{mode:"evidence"}>,expected:string,timelineStartTick:number,tools:MediaTools,signal?:AbortSignal):Promise<ExperimentalSpeechResult>{
 const config=[process.env.AIVORA_F10_PYTHON,process.env.AIVORA_F10_ASR,process.env.AIVORA_F10_ALIGN,process.env.AIVORA_F10_BUNDLED_RUNNER];
 if(process.platform!=="linux"||process.env.AIVORA_F10_EXPERIMENTAL!=="1"||!config.every((p):p is string=>!!p&&isAbsolute(p)))throw Error("实验性 Qwen 离线识别未启用；仅支持预先配置的 Linux 本地模型。");
 const [python,asr,align,runner]=config as string[];
 const language=/^zh(?:-|$)/i.test(selection.language)?"Chinese":/^en(?:-|$)/i.test(selection.language)?"English":undefined;
 if(!language||!lexical(expected))throw Error("实验仅支持已保存的中英文字幕。");
 const controller=new AbortController(),cancel=()=>controller.abort();
 signal?.addEventListener("abort",cancel,{once:true});if(signal?.aborted)cancel();
 const timer=setTimeout(cancel,180_000);
 const abort=controller.signal;
 const dir=await mkdtemp(join(tmpdir(),"aivora-local-qwen-"));
 const session=new SpeechAuditionSession();
 abort.addEventListener("abort",()=>session.cancel(),{once:true});
 try{
  checkAbort(abort);
  const raw=join(dir,"checked.wav"),wave=join(dir,"mono.wav"),spec=join(dir,"request.json");
  const shot=await session.run(repo,{kind:"speechAudition",requestId:randomUUID(),projectId:snapshot.project.id,revision:snapshot.revision,selection,outputPath:raw},tools);
  const src=shot.audio,duration=src.sourceOutTick-src.sourceInTick;
  if(duration<=0||duration>16*TICKS_PER_SECOND||duration%15!==0)throw Error("实验限 16 秒且须能精确映射 16kHz 样本。");
  const args=["-hide_banner","-v","error","-xerror","-nostdin",...LOCAL_INPUT_OPTIONS,"-i",raw,"-map","0:a:0","-ac","1","-ar","16000","-c:a","pcm_s16le"];
  await runMedia(tools.ffmpegPath,[...args,"-f","wav",wave],abort);
  const pcm=await runMediaBuffer(tools.ffmpegPath,["-v","error","-xerror","-nostdin",...LOCAL_INPUT_OPTIONS,"-i",wave,"-f","s16le","-"],abort);
  const sampleCount=duration/15;
  if(pcm.length!==sampleCount*2||!pcm.some(b=>b!==0))throw Error("实际重采样范围不精确或完全静音。");
  const pcmSha256=createHash("sha256").update(pcm).digest("hex");
  await writeFile(spec,JSON.stringify({language,expected}),{flag:"wx",signal:abort});
  const rawResponse=await runMedia(python!,["-I","-B",runner!,wave,asr!,align!,spec],abort);
  const live=await fingerprint(repo.resolveAssetPath(src.assetId),abort);
  if(live.sha256!==src.sourceSha256||repo.snapshot().revision!==snapshot.revision)throw Error("原配音或工程已变化。");
  checkAbort(abort);
  return verifyExperimentalSpeech(JSON.parse(rawResponse),{language,expected,sampleCount,pcmSha256,sourceSha256:src.sourceSha256,sourceInTick:src.sourceInTick,timelineStartTick});
 }finally{clearTimeout(timer);signal?.removeEventListener("abort",cancel);session.cancel();await rm(dir,{recursive:true,force:true});}
}
