import {useEffect,useLayoutEffect,useRef,useState} from "react";
import {ticksToSeconds} from "../timeline";
import type {SpeechAuditionRequest,SpeechAuditionResult} from "../app/speech-audition-contract";

export function VoiceAudition({request,onClose,onPlay}:{request:SpeechAuditionRequest;onClose():void;onPlay?():void}){
 const [result,setResult]=useState<(SpeechAuditionResult&{url:string})>();
 const [error,setError]=useState("");
 const player=useRef<HTMLAudioElement>(null);
 // Detaching a playing HTMLMediaElement is not a stop command; actively
 // release its buffered playback before the selected source changes.
 useLayoutEffect(()=>{const element=player.current;if(element)return()=>{element.pause();element.removeAttribute("src");element.load();};},[result?.url]);
 useEffect(()=>{
  let live=true;
  window.aivoraV4.request(request).then(response=>{
   if(!live)return;
   if(response.kind==="speechAudition"&&response.projectId===request.projectId&&response.revision===request.revision&&response.requestId===request.requestId)setResult(response);
   else setError("独立试听已取消或失效，请重新选择。");
  }).catch(e=>{if(live)setError(e instanceof Error?e.message:String(e));});
  return()=>{live=false;void window.aivoraV4.request({kind:"releaseSpeechAudition",projectId:request.projectId,revision:request.revision,requestId:request.requestId}).catch(()=>{});};
 },[request]);
 return <section className="candidate-row" data-testid="voice-audition">
  <strong>{request.selection.mode==="candidate"?"待绑定音频":request.selection.mode==="evidence"?"当前证据原声音频":"当前绑定音频"} · 独立原声试听</strong>
  <p className="hint">仅播放选定源片段，不含环境声、配乐或时间线音量处理；试听不会绑定、应用或批准任何内容。</p>
  {!result&&!error&&<p role="status">正在核对原声音频及样本区间…</p>}
  {result&&<><small>{result.audio.name} · {ticksToSeconds(result.audio.sourceInTick).toFixed(3)}–{ticksToSeconds(result.audio.sourceOutTick).toFixed(3)} s · {result.audio.sampleRate} Hz · {result.audio.channels} 声道 · {result.audio.sampleCount} 样本 · 原件 SHA256 {result.audio.sourceSha256.slice(0,12)}</small>
   <audio ref={player} aria-label="独立原声试听" controls autoPlay preload="auto" style={{width:"100%"}} onPlay={onPlay} src={result.url} onError={()=>setError("浏览器无法播放此原声音频格式，请保留原配音并选择适用的 PCM WAV。")}/></>}
  {error&&<p role="alert">只试听失败（不影响配音绑定）：{error}</p>}
  <button onClick={onClose}>关闭独立试听</button>
 </section>;
}
