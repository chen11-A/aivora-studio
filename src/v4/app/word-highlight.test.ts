import {describe,it,expect} from "vitest";
import {mkdtempSync,mkdirSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {createProject,prepareSpeechEvidenceBinding,type ProjectCommand,type StoredSpeechEvidence} from "../core";
import {importMedia,previewFrame,exportMp4} from "../media";
import {runMedia} from "../media/process";
import {compileTimeline,trimClip,setVideoRetime,setAudioClipMuted,type TimelineDocument} from "../timeline";
import {parseSpeechEvidence,TRANSCRIBE_MODEL,type TranscriptionResult} from "../speech-align";
import {compileSubtitles,exportAss,exportSrt,parseSrt,parseAss} from "../subtitles";
import {wordHighlightCandidate,updateWordHighlightApproval,prepareWordHighlights,activeSubtitleDocument} from "./word-highlight";
import {prepareProductionComposition} from "./production-composition";
import {listSpeechReview} from "./speech-review";
const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||process.env.AIVORA_FFPROBE_PATH||process.env.FFPROBE_PATH||"ffprobe"};
const font=resolve("resources/fonts/NotoSansCJK-Regular.ttc"),width=640,height=360;
const empty:TimelineDocument={version:1,frameRate:{num:30,den:1},width,height,tracks:[]};
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
function colors(path:string,frame?:number){
 const r=spawnSync(tools.ffmpegPath,["-v","error","-threads","1","-filter_threads","1","-i",path,...(frame===undefined?[]:["-vf",`select=eq(n\\,${frame})`]),"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"],{maxBuffer:2*1024*1024,windowsHide:true});
 if(r.status!==0)throw Error(r.stderr.toString());expect(r.stdout.length).toBe(width*height*3);
 let yellow=0,white=0,xsum=0;for(let i=0;i<r.stdout.length;i+=3){const [red,green,blue]=r.stdout.subarray(i,i+3);if(red!>160&&green!>160&&blue!<85){yellow++;xsum+=(i/3)%width;}if(red!>160&&green!>160&&blue!>160)white++;}
 return {yellow,white,centroid:yellow?xsum/yellow:null};
}

describe("actual word-highlight composition from explicitly approved speech evidence",()=>{
 it("retains human text, verifies full byte/time coverage, renders exact pixel intervals; stale trim/retime falls back",async()=>{
  const retain=process.env.AIVORA_TEST_WORD_HIGHLIGHT_FIXTURE_DIR,root=retain??mkdtempSync(join(tmpdir(),"aivora-word-highlight-"));if(retain)mkdirSync(root);
  const project=join(root,"project"),text="甲：你好世界。",lineText="你好世界。";
  const repo=createProject(project,{title:"逐词字幕测试：注入协议非真实识别",scriptText:text,episodes:[{id:"e",title:"第一集"}],timeline:empty},compileTimeline);
  let serial=0;const run=(command:ProjectCommand<TimelineDocument>)=>repo.execute({operationId:`op-${++serial}`,expectedRevision:repo.snapshot().revision,command});
  try{
   const videoPath=join(root,"black.mp4"),voicePath=join(root,"quiet.wav");
   await runMedia(tools.ffmpegPath,["-v","error","-f","lavfi","-i",`color=black:s=${width}x${height}:r=30:d=2`,"-c:v","libx264","-threads","2","-pix_fmt","yuv420p",videoPath]);
   await runMedia(tools.ffmpegPath,["-v","error","-f","lavfi","-i","anullsrc=r=24000:cl=mono","-t","1","-c:a","pcm_s16le",voicePath]);
   const video=await importMedia(videoPath,project,tools),voice=await importMedia(voicePath,project,tools);run({type:"addAsset",asset:video});run({type:"addAsset",asset:voice});
   const scriptRevision=repo.snapshot().film.scriptRevision;
   run({type:"setFilmOutline",outline:{id:"o",scriptRevision,scenes:[{id:"s",episodeId:"e",title:"场景"}],entities:[{id:"actor",kind:"character",name:"甲"}],beats:[{id:"beat",sceneId:"s",kind:"dialogue",text:lineText,speakerId:"actor",sourceStart:0,sourceEnd:text.length}]}});
   run({type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots:[{id:"shot",sceneId:"s",title:"对白",beatIds:["beat"],lines:[{beatId:"beat",speakerId:"actor",text:lineText}],durationTick:480000,referenceEntityIds:["actor"]}]}});run({type:"adoptDirectorProposal",proposalId:"p"});
   const take={id:"take",shotId:"shot",assetId:video.id,scriptRevision,outlineId:"o",proposalId:"p",referenceCandidateIds:[],sourceInTick:0,sourceOutTick:480000};run({type:"addShotTake",take});
   run({type:"adoptShotTake",takeId:"take",timeline:{...empty,audioMode:"tracks",tracks:[{id:"v",kind:"video",clips:[{id:"picture",shotId:"shot",takeId:"take",assetId:video.id,sourceInTick:0,sourceOutTick:480000,timelineStartTick:0}]},{id:"voice",kind:"audio",clips:[{id:"voice-clip",assetId:voice.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:0}]}]}});
   run({type:"setEpisodeSubtitles",episodeId:"e",document:{version:1,language:"zh-CN",lines:[{id:"line",beatId:"beat",shotId:"shot",takeId:"take",originClipId:"picture",videoAssetId:video.id,sourceInTick:0,sourceOutTick:480000,sourceText:lineText,variants:[{language:"zh-CN",text:lineText,revision:0,manual:true,voice:{assetId:voice.id,sourceInTick:0,sourceOutTick:240000}}]}]}});
   const binding=prepareSpeechEvidenceBinding(repo.snapshot(),{lineId:"line",language:"zh-CN",audioClipId:"voice-clip"});
   // Actual source bytes are quiet WAV; the model protocol is an explicit injected fixture only.
   const speech=parseSpeechEvidence({id:"interactions/injected-word-highlight",model:TRANSCRIBE_MODEL,status:"completed",steps:[{type:"model_output",content:[{type:"text",text:lineText,annotations:[{type:"word_info",text:"你好",speaker:"fixture-speaker",start_offset:"0.100s",end_offset:"0.400s",start_index:0,end_index:6},{type:"word_info",text:"世界",speaker:"fixture-speaker",start_offset:"0.500s",end_offset:"0.900s",start_index:6,end_index:12}]}]}]}, {audioSha256:binding.voiceSha256,placement:binding.placement,sampleRate:24000,sampleCount:24000,requestedModel:TRANSCRIBE_MODEL,expectedTurns:binding.expectedTurns,diarizationRequested:true});
   const result:TranscriptionResult={kind:"candidate",requestId:hash("word highlight fixture"),responseId:speech.responseId,evidence:speech};
   const record=repo.saveSpeechEvidence(binding,result,{request_id:result.requestId,target_revision:binding.bindingId,response_id:result.responseId,state:"candidate",model:TRANSCRIBE_MODEL,model_version:TRANSCRIBE_MODEL});
   const original=repo.snapshot(),doc=activeSubtitleDocument(original)!,plan=compileTimeline(original.timeline),compiled=compileSubtitles(doc,plan);
   expect(listSpeechReview(repo)[0]?.highlight).toEqual({eligible:true,approved:false});
   expect(()=>updateWordHighlightApproval(repo,original,{kind:"approve",recordId:record.recordId,characterId:"fixture-speaker"})).toThrow();
   const bad=(mutate:(r:StoredSpeechEvidence)=>void)=>{const r=structuredClone(record);mutate(r);expect(()=>wordHighlightCandidate(r,doc,compiled,plan)).toThrow();};
   bad(r=>{(r.result.evidence.words[0] as {textByteRange:unknown}).textByteRange=null;});bad(r=>{(r.result.evidence.words[1] as {speakerLabel:string}).speakerLabel="other";});bad(r=>{(r.result.evidence as {transcript:string}).transcript="你好世界";});bad(r=>{(r.result.evidence.words[0] as {startTick:number}).startTick=24001;(r.result.evidence.words[0] as {endTick:number}).endTick=24002;});
   expect(prepareWordHighlights(doc,compiled,plan,[record]).plan.cues[0]?.wordHighlights).toBeUndefined();
   const approved=updateWordHighlightApproval(repo,original,{kind:"approve",recordId:record.recordId,characterId:"actor"});run({type:"setEpisodeSubtitles",episodeId:"e",document:approved});
   expect(activeSubtitleDocument(repo.snapshot())?.lines).toEqual(doc.lines);expect(repo.listSpeechEvidence()[0]?.status).toBe("current");expect(listSpeechReview(repo)[0]?.highlight).toEqual({eligible:true,approved:true});
   const composition=()=>prepareProductionComposition(repo.snapshot(),{subtitleFontPath:font,speechEvidence:repo.listSpeechEvidence()});
   const c=composition();expect(c.subtitleNotes).toEqual([]);expect(c.subtitles?.cues[0]?.wordHighlights).toEqual([{startTick:24000,endTick:96000,textStart:0,textEnd:2},{startTick:120000,endTick:216000,textStart:2,textEnd:4}]);
   expect(parseSrt(exportSrt(c.subtitles!))[0]?.text).toBe(lineText);expect(exportAss(c.subtitles!,{width,height})).toContain("{\\c&H00FFFF&}你好{\\c&HFFFFFF&}世界。");
   const resolver=(id:string)=>repo.resolveAssetPath(id),output=join(root,"highlight.mp4");await exportMp4(c.plan,resolver,output,tools,undefined,c.options);
   const first=colors(output,6),second=colors(output,20),gap=colors(output,13),before=colors(output,2);expect(first.yellow).toBeGreaterThan(12);expect(second.yellow).toBeGreaterThan(12);expect(first.centroid!).toBeLessThan(second.centroid!);expect(gap.yellow).toBe(0);expect(before.yellow).toBe(0);expect(gap.white).toBeGreaterThan(30);
   const png=join(root,"highlight.png");await previewFrame(c.plan,6,resolver,png,tools,undefined,c.options);expect(colors(png).yellow).toBeGreaterThan(12);
   run({type:"replaceTimeline",timeline:setAudioClipMuted(repo.snapshot().timeline,"voice","voice-clip",true)});
   const silent=composition();expect(silent.subtitleNotes[0]).toContain("配音已静音");expect(silent.subtitles?.cues[0]?.wordHighlights).toBeUndefined();
   const muted=join(root,"muted.png");await previewFrame(silent.plan,6,resolver,muted,tools,undefined,silent.options);expect(colors(muted).yellow).toBe(0);expect(colors(muted).white).toBeGreaterThan(30);
   repo.undo(repo.snapshot().revision,"undo-mute");expect(composition().subtitles?.cues[0]?.wordHighlights?.length).toBe(2);
   // Trim or retime invalidates binding; plain text remains and fallback reason returned.
   run({type:"replaceTimeline",timeline:trimClip(repo.snapshot().timeline,"v","picture",8000,480000)});const stale=composition();expect(stale.subtitleNotes[0]).toContain("回退普通字幕");expect(stale.subtitles?.cues[0]?.text).toBe(lineText);expect(stale.subtitles?.cues[0]?.wordHighlights).toBeUndefined();expect(parseAss(exportAss(stale.subtitles!,{width,height}))[0]?.text).toBe(lineText);const fallback=join(root,"fallback.png");await previewFrame(stale.plan,6,resolver,fallback,tools,undefined,stale.options);expect(colors(fallback).yellow).toBe(0);expect(colors(fallback).white).toBeGreaterThan(30);
   repo.undo(repo.snapshot().revision,"undo-trim");expect(composition().subtitles?.cues[0]?.wordHighlights?.length).toBe(2);
   run({type:"replaceTimeline",timeline:setVideoRetime(repo.snapshot().timeline,"v","picture",{kind:"speed",num:1,den:2})});expect(composition().subtitleNotes[0]).toContain("回退普通字幕");repo.undo(repo.snapshot().revision,"undo-retime");
   const cleared=updateWordHighlightApproval(repo,repo.snapshot(),{kind:"clear",lineId:"line",language:"zh-CN"});run({type:"setEpisodeSubtitles",episodeId:"e",document:cleared});expect(activeSubtitleDocument(repo.snapshot())?.lines).toEqual(doc.lines);expect(composition().subtitles?.cues[0]?.wordHighlights).toBeUndefined();
  }finally{repo.close();if(!retain)rmSync(root,{recursive:true,force:true});}
 },60000);
});
