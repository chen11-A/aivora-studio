// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {mkdtempSync,rmSync,readFileSync,existsSync,writeFileSync,readdirSync,mkdirSync,unlinkSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID,createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {createProject,openProject,prepareSpeechEvidenceBinding,type ProjectCommand} from "../core";
import {importMedia,renderPcm} from "../media";
import {parseSpeechEvidence,TRANSCRIBE_MODEL,type TranscriptionResult} from "../speech-align";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {SubtitlePanel} from "./SubtitlePanel";
import {SpeechAuditionPreviewSession} from "../app/speech-audition-preview";
import type {SpeechAuditionRequest,SpeechAuditionSelection} from "../app/speech-audition-contract";
import type {Snapshot,WorkerEvent,WorkerEnvelope,WorkerRequest,WorkerResponse,RevisionEdit} from "../app/contracts";

const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
const hash=(b:Uint8Array|string)=>createHash("sha256").update(b).digest("hex");
const ff=(args:string[])=>{
 const r=spawnSync(tools.ffmpegPath,["-nostdin","-v","error","-threads","1","-filter_threads","1",...args],{maxBuffer:8*1024*1024,windowsHide:true});
 if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;
};
async function openTransport(){
 let listener!:(event:{data:WorkerEnvelope})=>void;const pending=new Map<string,(r:WorkerEvent)=>void>();
 const saved=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof listener)=>{listener=fn;},postMessage:(r:WorkerEvent)=>{if(!("ready"in r)){pending.get(r.id)?.(r);pending.delete(r.id);}}}});
 try{await import("../app/worker");}finally{if(saved)Object.defineProperty(process,"parentPort",saved);else Reflect.deleteProperty(process,"parentPort");}
 return(request:WorkerRequest)=>new Promise<WorkerResponse>((ok,no)=>{const id=randomUUID();pending.set(id,r=>{if("ready"in r||r.id!==id)no(Error("unexpected reply"));else if(!r.ok)no(Error(r.error));else ok(r.response);});listener({data:{id,request}});});
}
it("real isolated audition verifies exact pending, bound and evidence PCM without changing the project",async()=>{
 const scratch=mkdtempSync(join(tmpdir(),"aivora-f10-user-path-")),project=join(scratch,"project");
 const empty:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[]};
 const scriptText="甲：你好世界。";
 const repo=createProject(project,{title:"Synthetic marker/fictional recognition fixture; no actual speech",scriptText,episodes:[{id:"e",title:"第一集"}],timeline:empty},compileTimeline);
 const run=(command:ProjectCommand<TimelineDocument>)=>repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
 const host=document.createElement("div");document.body.appendChild(host);const root=createRoot(host);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 let request:Awaited<ReturnType<typeof openTransport>>|undefined;
 try{
  // Non-musical, deterministic PCM markers only. The provider text below is a protocol fixture, never an actual transcription.
  ff(["-f","lavfi","-i","color=blue:s=320x180:r=30:d=2","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",join(scratch,"video.mp4")]);
  ff(["-f","lavfi","-i","aevalsrc=if(lt(n\\,6000)\\,0\\,0.2):s=24000:d=1","-c:a","pcm_s16le",join(scratch,"voice.wav")]);
  ff(["-f","lavfi","-i","aevalsrc=if(lt(n\\,12000)\\,0.1\\,0.5):s=24000:d=1","-c:a","pcm_s16le",join(scratch,"candidate.wav")]);
  ff(["-f","lavfi","-i","aevalsrc=0.07|0.07:s=48000:d=2","-c:a","pcm_s16le",join(scratch,"ambient.wav")]);
  const add=async(n:string)=>{const a=await importMedia(join(scratch,n),project,tools);run({type:"addAsset",asset:a});return a;};
  const video=await add("video.mp4"),voice=await add("voice.wav"),candidate=await add("candidate.wav"),ambient=await add("ambient.wav");
  ff(["-f","lavfi","-i","aevalsrc=if(lt(n\\,24000)\\,0.125\\,0.25)|if(lt(n\\,24000)\\,-0.125\\,-0.25):s=48000:d=1","-c:a","pcm_s16le",join(scratch,"stereo.wav")]);
  ff(["-f","lavfi","-i","anullsrc=r=24000:cl=mono","-t","1","-c:a","pcm_s16le",join(scratch,"silent.wav")]);
  const stereo=await add("stereo.wav"),silent=await add("silent.wav");
  const voiceBytes=readFileSync(join(project,voice.relativePath)),candidateBytes=readFileSync(join(project,candidate.relativePath)),ambientBytes=readFileSync(join(project,ambient.relativePath)),videoBytes=readFileSync(join(project,video.relativePath));
  const scriptRevision=repo.snapshot().film.scriptRevision;
  run({type:"setFilmOutline",outline:{id:"o",scriptRevision,scenes:[{id:"s",episodeId:"e",title:"场景"}],entities:[{id:"actor",kind:"character",name:"甲"}],beats:[{id:"b",sceneId:"s",kind:"dialogue",text:"你好世界。",speakerId:"actor",sourceStart:0,sourceEnd:scriptText.length}]}});
  run({type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots:[{id:"shot",sceneId:"s",title:"对白",beatIds:["b"],lines:[{beatId:"b",speakerId:"actor",text:"你好世界。"}],durationTick:480000,referenceEntityIds:["actor"]}]}});
  run({type:"adoptDirectorProposal",proposalId:"p"});
  const take={id:"take",shotId:"shot",assetId:video.id,scriptRevision,outlineId:"o",proposalId:"p",referenceCandidateIds:[],sourceInTick:0,sourceOutTick:480000};run({type:"addShotTake",take});
  run({type:"adoptShotTake",takeId:take.id,timeline:{...empty,tracks:[
   {id:"v",kind:"video",clips:[{id:"picture",shotId:"shot",takeId:"take",assetId:video.id,sourceInTick:0,sourceOutTick:480000,timelineStartTick:0}]},
   {id:"ambient",kind:"audio",clips:[{id:"ambient-clip",assetId:ambient.id,sourceInTick:0,sourceOutTick:480000,timelineStartTick:0,audioRole:"ambience"}]},
   {id:"subtitle-voice:line",kind:"audio",clips:[{id:"subtitle-voice-clip:line",assetId:voice.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:8000,audioRole:"dialogue"}]}]}});
  run({type:"setEpisodeSubtitles",episodeId:"e",document:{version:1,language:"zh-CN",lines:[{id:"line",beatId:"b",shotId:"shot",takeId:"take",originClipId:"picture",videoAssetId:video.id,sourceInTick:0,sourceOutTick:480000,sourceText:"你好世界。",variants:[{language:"zh-CN",text:"你好世界。",revision:0,manual:true,voice:{assetId:voice.id,sourceInTick:0,sourceOutTick:240000}},{language:"en-US",text:"Hello.",revision:0,manual:true,voice:{assetId:stereo.id,sourceInTick:120000,sourceOutTick:240000}}]}]}});
  const binding=prepareSpeechEvidenceBinding(repo.snapshot(),{lineId:"line",language:"zh-CN",audioClipId:"subtitle-voice-clip:line"});
  const evidence=parseSpeechEvidence({id:"interactions/injected-test-only",model:TRANSCRIBE_MODEL,status:"completed",steps:[{type:"model_output",content:[{type:"text",text:"你好世界。",annotations:[{type:"word_info",text:"你好",speaker:"fixture-speaker",start_offset:"0.250s",end_offset:"0.400s"},{type:"word_info",text:"世界",speaker:"fixture-speaker",start_offset:"0.500s",end_offset:"0.900s"},{type:"word_info",text:"。",speaker:"fixture-speaker"}]}]}]}, {audioSha256:binding.voiceSha256,placement:binding.placement,sampleRate:24000,sampleCount:24000,requestedModel:TRANSCRIBE_MODEL,expectedTurns:binding.expectedTurns,diarizationRequested:true});
  const result:TranscriptionResult={kind:"candidate",requestId:hash("injected fixture"),responseId:evidence.responseId,evidence};
  const saved=repo.saveSpeechEvidence(binding,result,{request_id:result.requestId,target_revision:binding.bindingId,response_id:result.responseId,state:"candidate",model:TRANSCRIBE_MODEL,model_version:TRANSCRIBE_MODEL});
  const original=repo.snapshot();repo.close();
  request=await openTransport();
  const opened=await request({kind:"open",directory:project});if(opened.kind!=="project")throw Error("project reply");
  const snapshot=opened.snapshot;expect(snapshot).toEqual(original);
  const sc={projectId:snapshot.project.id,revision:snapshot.revision};
  const cache=join(scratch,"cache");mkdirSync(cache);const urls=new Map<string,string>();
  const seen:WorkerRequest[]=[];let uiFlight:Promise<unknown>|undefined;
  const preview=new SpeechAuditionPreviewSession({send:q=>{seen.push(q);return request!(q);},cancel:q=>request!(q),
   publish:path=>{const url="aivora-preview://local/"+randomUUID();urls.set(url,path);return url;},
   revoke:url=>{const path=urls.get(url);if(path)unlinkSync(path);urls.delete(url);}});
  Object.defineProperty(window,"aivoraV4",{configurable:true,value:{request:(q:WorkerRequest)=>{
   if(q.kind==="speechAudition")return uiFlight=preview.prepare(q,cache);
   if(q.kind==="releaseSpeechAudition"){preview.release(q);return Promise.resolve({kind:"cancelled"});}
   seen.push(q);return uiFlight=request!(q);
  }}});
  const edits=vi.fn<(c:RevisionEdit,d:string)=>void>(),pauseProgramme=vi.fn();const plan=compileTimeline(snapshot.timeline);
  const show=(s:Snapshot,programmePlayback=0)=>React.act(async()=>root.render(React.createElement(SubtitlePanel,{snapshot:s,plan:compileTimeline(s.timeline),clip:s.timeline.tracks[0]!.clips[0],frameTick:8000,busy:false,edit:edits,exportSrt:()=>{},programmePlayback,onAuditionStart:pauseProgramme})));
  await show(snapshot);
  (host.querySelector("details.subtitle-panel") as HTMLDetailsElement).open=true;
  async function select(name:string,value:string){const el=host.querySelector<HTMLSelectElement>('select[aria-label="'+name+'"]')!;expect(el).toBeTruthy();await React.act(async()=>{el.value=value;el.dispatchEvent(new Event("change",{bubbles:true}));});}
  async function input(name:string,value:string){const el=host.querySelector<HTMLInputElement>('input[aria-label="'+name+'"]')!;await React.act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(el,value);el.dispatchEvent(new Event("input",{bubbles:true}));});}
  const button=(name:string)=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent===name)!;
  const press=async(name:string)=>{uiFlight=undefined;await React.act(async()=>{const b=button(name);expect(b).toBeTruthy();expect(b.disabled).toBe(false);b.click();});if(uiFlight)await React.act(async()=>{await uiFlight;});};
  const audio=()=>host.querySelector<HTMLAudioElement>('audio[aria-label="独立原声试听"]');
  const getAudio=async()=>{await vi.waitFor(()=>{if(host.querySelector(".candidate-row[data-testid=voice-audition] [role=alert]"))throw Error(host.textContent??"");expect(audio()?.getAttribute("src"),host.textContent??"").toBeTruthy();},{timeout:10000});const url=audio()!.getAttribute("src")!;return {url,path:urls.get(url)!};};
  const pcm=(path:string,codec="pcm_s16le")=>ff(["-i",path,"-map","0:a:0","-c:a",codec,"-f",codec==="pcm_s16le"?"s16le":"f32le","-"]);
  const resolveMedia=(id:string)=>join(project,snapshot.assets.find(a=>a.id===id)!.relativePath);
  await renderPcm(plan,resolveMedia,join(scratch,"full-before.wav"),tools);
  const initialMix=pcm(join(scratch,"full-before.wav"),"pcm_f32le");
  await select("选择字幕条目","line");await input("字幕语言代码","zh-CN");
  await select("字幕配音素材",candidate.id);await input("配音源结束秒数",".5");
  await press("试听待绑定音频");const pending=await getAudio();
  const candidatePcm=pcm(resolveMedia(candidate.id)),pendingPcm=pcm(pending.path);expect(pendingPcm.length).toBe(12000*2);
  expect(pendingPcm).toEqual(candidatePcm.subarray(0,12000*2));
  expect(candidatePcm.readInt16LE(12000*2)).toBe(16384);expect(pendingPcm.readInt16LE(11999*2)).toBeLessThan(4000);
  expect(host.textContent).toContain("12000 样本");expect(edits).not.toHaveBeenCalled();
  // Source selection changing away and back never reactivates an old player.
  const paused=vi.spyOn(audio()!,"pause");await input("配音源结束秒数",".75");expect(paused).toHaveBeenCalledOnce();expect(audio()).toBeNull();expect(urls.has(pending.url)).toBe(false);expect(existsSync(pending.path)).toBe(false);
  await input("配音源结束秒数",".5");expect(audio()).toBeNull();
  await press("试听当前绑定音频");const bound=await getAudio();
  expect(readFileSync(bound.path)).toEqual(voiceBytes);expect(pcm(bound.path)).toEqual(pcm(resolveMedia(voice.id)));
  await input("字幕语言代码","en-US");expect(audio()).toBeNull();expect(urls.has(bound.url)).toBe(false);
  await press("试听当前绑定音频");const nonzero=await getAudio();
  expect(pcm(nonzero.path)).toEqual(pcm(resolveMedia(stereo.id)).subarray(24000*2*2));expect(host.textContent).toContain("48000 Hz · 2 声道 · 24000 样本");
  await input("字幕语言代码","zh-CN");await select("字幕配音素材",silent.id);await input("配音源结束秒数","");
  await press("试听待绑定音频");const quiet=await getAudio();expect(pcm(quiet.path)).toEqual(Buffer.alloc(48000));await press("关闭独立试听");expect(audio()).toBeNull();expect(urls.size).toBe(0);
  (host.querySelector("details.speech-review") as HTMLDetailsElement).open=true;
  await press("查看已保存语音证据");await vi.waitFor(()=>expect(host.textContent).toContain("1 条语音证据"));
  await select("语音证据记录",saved.recordId);expect(host.querySelector('[data-testid="speech-evidence"]')?.getAttribute("data-status")).toBe("current");
  await press("试听当前证据原声");const fromEvidence=await getAudio();expect(readFileSync(fromEvidence.path)).toEqual(voiceBytes);
  expect(host.textContent).toContain("尚未人工复核");await show(snapshot,1);expect(audio()).toBeNull();expect(urls.size).toBe(0);expect(pauseProgramme.mock.calls.length).toBeGreaterThanOrEqual(5);expect(edits).not.toHaveBeenCalled();

  const selection:SpeechAuditionSelection={mode:"bound",episodeId:"e",lineId:"line",language:"zh-CN"};
  const direct=(sel:SpeechAuditionSelection,overrides:Partial<SpeechAuditionRequest>={},outputPath=join(cache,randomUUID()+".wav"))=>({kind:"speechAudition" as const,...sc,requestId:randomUUID(),selection:sel,...overrides,outputPath});
  for(const invalid of [
   direct(selection,{revision:sc.revision-1}),
   direct(selection,{projectId:"another-project"}),
   direct({...selection,episodeId:"another-episode"}),
   direct({...selection,lineId:"missing"}),
   direct({...selection,mode:"evidence",recordId:"other-record"}),
   direct({...selection,mode:"candidate",assetId:candidate.id,sourceOutTick:120001}),
  ]){await expect(request(invalid)).rejects.toThrow();expect(existsSync(invalid.outputPath)).toBe(false);}
  const preexisting=join(cache,"existing.wav");writeFileSync(preexisting,Buffer.from("do not clobber"));
  await expect(request(direct(selection,{},preexisting))).rejects.toThrow("输出文件已存在");expect(readFileSync(preexisting).toString()).toBe("do not clobber");unlinkSync(preexisting);
  // Same-size CAS tamper (only the synthetic fixture). Neither preview nor evidence may become current.
  try{
   const changed=Buffer.from(voiceBytes);changed[changed.length-2]=changed[changed.length-2]!^1;writeFileSync(resolveMedia(voice.id),changed);
   const tampered=direct(selection);await expect(request(tampered)).rejects.toThrow();expect(existsSync(tampered.outputPath)).toBe(false);
   const old=direct({...selection,mode:"evidence",recordId:saved.recordId});await expect(request(old)).rejects.toThrow();expect(existsSync(old.outputPath)).toBe(false);
  }finally{writeFileSync(resolveMedia(voice.id),voiceBytes);}
  // Cancel a real Worker decode after staging already exists; no output or staging remains.
  const cancelled=direct({...selection,mode:"candidate",assetId:candidate.id,sourceOutTick:120000});
  const task=request(cancelled);
  const observe=task.then(()=>false,()=>true);
  await vi.waitFor(()=>expect(readdirSync(cache).some(f=>f.startsWith(".aivora-media-"))).toBe(true),{interval:5,timeout:10000});
  expect((await request({kind:"releaseSpeechAudition",...sc,requestId:cancelled.requestId})).kind).toBe("cancelled");
  expect(await observe).toBe(true);expect(existsSync(cancelled.outputPath)).toBe(false);
  expect(readdirSync(cache)).toEqual([]);
  // Real old evidence rejected after script revision, while ordinary historical evidence can still be read.
  const changed=await request({kind:"edit",...sc,operationId:randomUUID(),edit:{type:"editScript",scriptText:scriptText+"\n转身。"}});
  if(changed.kind!=="project")throw Error("edit response");
  const changedIdentity={projectId:changed.snapshot.project.id,revision:changed.snapshot.revision};
  await expect(request(direct({...selection,mode:"evidence",recordId:saved.recordId},changedIdentity))).rejects.toThrow("语音证据");
  const restored=await request({kind:"edit",...changedIdentity,operationId:randomUUID(),edit:{type:"undo"}});if(restored.kind!=="project")throw Error("undo response");
  expect(restored.snapshot.timeline).toEqual(original.timeline);expect(restored.snapshot.production.subtitleDocuments).toEqual(original.production.subtitleDocuments);
  await renderPcm(compileTimeline(restored.snapshot.timeline),resolveMedia,join(scratch,"full-after.wav"),tools);
  expect(pcm(join(scratch,"full-after.wav"),"pcm_f32le")).toEqual(initialMix);
  expect(readFileSync(resolveMedia(voice.id))).toEqual(voiceBytes);expect(readFileSync(resolveMedia(candidate.id))).toEqual(candidateBytes);
  expect(readFileSync(resolveMedia(ambient.id))).toEqual(ambientBytes);expect(readFileSync(resolveMedia(video.id))).toEqual(videoBytes);
  await request({kind:"close"});request=undefined;const reopen=openProject(project,compileTimeline);try{expect(reopen.snapshot()).toEqual(restored.snapshot);expect(reopen.listSpeechEvidence()[0]?.status).toBe("current");}finally{reopen.close();}
  console.log(JSON.stringify({audit:"actual React+Main lease+Worker+SQLite; synthetic PCM only",candidateSamples:pendingPcm.length/2,excludedCandidateMarker:16384,nonzeroStereoSamples:24000,fullVoiceSha:hash(voiceBytes),silentSamples:24000,evidenceExact:true,sourceGridRejection:true,wrongScopeRejected:true,midStagingCancel:true,noResidual:true,mixByteEqual:true,originalAssetsUnchanged:true,realProviderCalls:0}));
 }finally{
  if(request)await request({kind:"close"});try{repo.close();}catch{/* already closed */}
  await React.act(async()=>root.unmount());host.remove();Reflect.deleteProperty(window,"aivoraV4");vi.unstubAllGlobals();rmSync(scratch,{recursive:true,force:true});
 }
},60000);
