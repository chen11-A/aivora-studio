import {mkdtemp,writeFile,rm,unlink} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import type {ProjectRepository} from "../core";
import {readApprovedSpeechAudio} from "../speech-align";
import {TICKS_PER_SECOND,type TimelineDocument} from "../timeline";
import type {MediaTools} from "../media";
import {checkAbort,fingerprint,LOCAL_INPUT_OPTIONS,publishNew,runMedia} from "../media/process";
import type {SpeechAuditionRequest,SpeechAuditionSelection,ReleaseSpeechAudition,SpeechAuditionResult} from "./speech-audition-contract";
import type {Snapshot} from "./contracts";

type Repo=ProjectRepository<TimelineDocument>;
type Job=SpeechAuditionRequest&{outputPath:string};
const matches=(a:{projectId:string;revision:number},b:Snapshot)=>a.projectId===b.project.id&&a.revision===b.revision;
export function selectedSpeechSource(repo:Repo,snapshot:Snapshot,sel:SpeechAuditionSelection){
 const doc=snapshot.production.subtitleDocuments.find(d=>d.episodeId===snapshot.production.activeEpisodeId)?.document;
 const line=doc?.lines.find(l=>l.id===sel.lineId);
 const variant=line?.variants.find(v=>v.language===sel.language);
 if(sel.episodeId!==snapshot.production.activeEpisodeId||!line||!variant)throw Error("请选择当前分集内的字幕条目和已保存语种。");
 let {assetId,sourceInTick,sourceOutTick}=variant.voice??{assetId:"",sourceInTick:0,sourceOutTick:0};
 if(sel.mode==="candidate"){assetId=sel.assetId;sourceInTick=0;sourceOutTick=sel.sourceOutTick;}
 else if(sel.mode==="evidence"){
  const record=repo.listSpeechEvidence().find(r=>r.recordId===sel.recordId&&r.status==="current"&&r.binding.episodeId===sel.episodeId&&r.binding.lineId===sel.lineId&&r.binding.language===sel.language);
  if(!record||record.binding.voiceAssetId!==assetId||record.binding.placement.sourceInTick!==sourceInTick||
    sourceInTick+record.binding.placement.clipDurationTick!==sourceOutTick)throw Error("请选择当前字幕和声音依据仍有效的语音证据。");
 }else if(sel.mode!=="bound")throw Error("未知的试听选择。");
 const asset=snapshot.assets.find(a=>a.id===assetId&&a.kind==="audio");
 if(!asset||asset.durationTick===undefined||!Number.isSafeInteger(sourceInTick)||!Number.isSafeInteger(sourceOutTick)||
    sourceInTick<0||sourceOutTick<=sourceInTick||sourceOutTick>asset.durationTick)throw Error("独立配音源范围无效。");
 return {asset,sourceInTick,sourceOutTick,line,variant};
}

// Preserve original PCM rate, channels and codec; no loudness/mix/resampling.
// Exact short WAV support is independent of ASR eligibility (and does not approve anything).
async function pcmSource(file:string,tools:MediaTools,signal:AbortSignal){
 const streams=(JSON.parse(await runMedia(tools.ffprobePath,["-v","error",...LOCAL_INPUT_OPTIONS,"-show_streams","-of","json",file],signal)) as {streams:{index:number;codec_type:string;codec_name:string;sample_rate:string;channels:number;time_base:string}[]}).streams;
 const stream=streams[0];
 if(streams.length!==1||!stream||stream.codec_type!=="audio"||
   !["pcm_u8","pcm_s16le","pcm_s24le","pcm_s32le","pcm_f32le","pcm_f64le"].includes(stream.codec_name)||
   stream.time_base!==`1/${stream.sample_rate}`)throw Error("当前试听需要连续单流 PCM WAV；不影响已有配音绑定。");
 let samples=0;
 await runMedia(tools.ffprobePath,["-v","error",...LOCAL_INPUT_OPTIONS,"-select_streams","a:0","-show_frames","-show_entries","frame=best_effort_timestamp,nb_samples","-of","compact=p=0:nk=0",file],signal,line=>{
  const pts=/(?:^|\|)best_effort_timestamp=(\d+)(?:\||$)/.exec(line);
  const count=/(?:^|\|)nb_samples=(\d+)(?:\||$)/.exec(line);
  if(!pts||!count||Number(pts[1])!==samples||!Number.isSafeInteger(Number(count[1]))||Number(count[1])<=0)throw Error("试听 WAV 样本时间不连续。");
  samples+=Number(count[1]);
 });
 return {codec:stream.codec_name,rate:Number(stream.sample_rate),channels:stream.channels,samples};
}
async function pcmDigest(file:string,codec:string,tools:MediaTools,signal:AbortSignal,trim?:string){
 const result=await runMedia(tools.ffmpegPath,["-hide_banner","-v","error","-xerror","-nostdin",...LOCAL_INPUT_OPTIONS,"-i",file,"-map","0:a:0",...(trim?["-af",trim]:[]),"-c:a",codec,"-f","hash","-hash","sha256","-"],signal);
 if(!/^SHA256=[0-9a-f]{64}\s*$/i.test(result))throw Error("独立原声样本摘要无法验证。");
 return result.trim();
}

/** One local, cancellable audition; never writes a project or touches its media. */
export class SpeechAuditionSession{
 private active?:{scope:SpeechAuditionRequest;controller:AbortController};
 cancel(request?:ReleaseSpeechAudition){
  if(this.active&&(!request||(request.requestId===this.active.scope.requestId&&request.projectId===this.active.scope.projectId&&request.revision===this.active.scope.revision))){
   const current=this.active;this.active=undefined;current.controller.abort();
  }
 }
 invalidate(snapshot:Snapshot){if(this.active&&!matches(this.active.scope,snapshot))this.cancel();}
 async run(repo:Repo,request:Job,tools:MediaTools):Promise<SpeechAuditionResult&{path:string}>{
  const snapshot=repo.snapshot();
  if(!matches(request,snapshot))throw Error("工程已发生变化，请刷新后重试。");
  const {asset,sourceInTick,sourceOutTick}=selectedSpeechSource(repo,snapshot,request.selection);
  this.cancel();
  const controller=new AbortController(),job={scope:request,controller},signal=controller.signal;
  this.active=job;
  let published=false,staging:string|undefined;
  try{
   const source=repo.resolveAssetPath(asset.id);
   const input=await readApprovedSpeechAudio(source,asset.sha256,tools,signal);
   if(input.byteLength!==asset.byteLength||input.durationTick!==asset.durationTick)throw Error("配音实测时长或内容已改变。");
   const tickPerSample=TICKS_PER_SECOND/input.sampleRate;
   if(sourceInTick%tickPerSample||sourceOutTick%tickPerSample)throw Error("试听范围不在原音频的整数样本边界；请调整源范围。");
   const start=sourceInTick/tickPerSample,end=sourceOutTick/tickPerSample,count=end-start;
   staging=await mkdtemp(join(tmpdir(),"aivora-audition-"));
   const captured=join(staging,"source.wav");
   const bytes=Buffer.from(input.data,"base64");
   await writeFile(captured,bytes,{flag:"wx",signal});
   const pcm=await pcmSource(captured,tools,signal);
   if(pcm.samples!==input.sampleCount||pcm.rate!==input.sampleRate||pcm.channels!==input.channels)throw Error("原声音频解码样本信息不一致。");
   const trim=`atrim=start_sample=${start}:end_sample=${end},asetpts=PTS-STARTPTS`;
   let receipt:Awaited<ReturnType<typeof fingerprint>>|undefined;
   await publishNew(request.outputPath,".wav",signal,async temporary=>{
    if(start===0&&end===input.sampleCount)await writeFile(temporary,bytes,{flag:"wx",signal});
    else await runMedia(tools.ffmpegPath,["-hide_banner","-v","error","-xerror","-nostdin","-n",...LOCAL_INPUT_OPTIONS,"-i",captured,"-map","0:a:0","-af",trim,"-c:a",pcm.codec,"-f","wav",temporary],signal);
    const rendered=await pcmSource(temporary,tools,signal);
    if(rendered.samples!==count||rendered.rate!==pcm.rate||rendered.channels!==pcm.channels||rendered.codec!==pcm.codec||
      await pcmDigest(captured,pcm.codec,tools,signal,trim)!==await pcmDigest(temporary,pcm.codec,tools,signal))throw Error("独立试听实际样本与原源区间不同。");
    receipt=await fingerprint(temporary,signal);
    const live=await fingerprint(source,signal);
    if(live.sha256!==asset.sha256||live.byteLength!==asset.byteLength||!matches(request,repo.snapshot()))throw Error("配音或工程已变化，请重新试听。");
    checkAbort(signal);
   });
   published=true;checkAbort(signal);
   if(this.active!==job||!matches(request,repo.snapshot()))throw Error("独立试听已失效。");
   return {kind:"speechAudition",projectId:request.projectId,revision:request.revision,requestId:request.requestId,path:request.outputPath,
    audio:{assetId:asset.id,name:asset.name,sourceSha256:asset.sha256,sourceInTick,sourceOutTick,sampleRate:pcm.rate,channels:pcm.channels,sampleCount:count,...receipt!}};
  }catch(error){if(published)await unlink(request.outputPath);throw error;}
  finally{if(this.active===job)this.active=undefined;if(staging)await rm(staging,{recursive:true,force:true});}
 }
}
