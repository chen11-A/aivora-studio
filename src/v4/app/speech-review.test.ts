import {describe,it,expect} from "vitest";
import {mkdtempSync,rmSync,mkdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {createProject,prepareSpeechEvidenceBinding, type ProjectCommand} from "../core";
import {importMedia} from "../media";
import {runMedia} from "../media/process";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {parseSpeechEvidence,TRANSCRIBE_MODEL,type TranscriptionResult} from "../speech-align";
import {listSpeechReview,suggestSpeechReview} from "./speech-review";

// Synthetic, explicitly injected provider protocol fixture; no remote calls.
// The GUI smoke uses the exact same repository through the ordinary Open dialog.
const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||process.env.AIVORA_FFMPEG_PATH||process.env.FFMPEG_PATH||"ffmpeg",
 ffprobePath:process.env.AIVORA_V4_FFPROBE||process.env.AIVORA_FFPROBE_PATH||process.env.FFPROBE_PATH||"ffprobe"};
const empty:TimelineDocument={version:1,frameRate:{num:30,den:1},width:320,height:180,tracks:[]};
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
describe("scoped speech review desktop boundary",()=>{
 it("builds an isolated evidence fixture and reviews without editing subtitles",async()=>{
  const retain=process.env.AIVORA_TEST_SPEECH_FIXTURE_DIR;
  const root=retain??mkdtempSync(join(tmpdir(),"aivora-speech-review-"));if(retain)mkdirSync(root);
  const project=join(root,"project"),text="甲：你好世界。";
  const repo=createProject(project,{title:"测试夹具：非真实模型识别",scriptText:text,episodes:[{id:"e",title:"第一集"},{id:"e2",title:"第二集"}],timeline:empty},compileTimeline);
  let serial=0;const run=(command:ProjectCommand<TimelineDocument>)=>repo.execute({operationId:`op-${++serial}`,expectedRevision:repo.snapshot().revision,command});
  try{
   const videoPath=join(root,"fixture.mp4"),audioPath=join(root,"fixture-quiet.wav");
   await runMedia(tools.ffmpegPath,["-v","error","-f","lavfi","-i","color=blue:s=320x180:r=30:d=2","-c:v","libx264","-threads","2","-pix_fmt","yuv420p",videoPath]);
   await runMedia(tools.ffmpegPath,["-v","error","-f","lavfi","-i","anullsrc=r=24000:cl=mono","-t","1","-c:a","pcm_s16le",audioPath]);
   const video=await importMedia(videoPath,project,tools),voice=await importMedia(audioPath,project,tools);
   run({type:"addAsset",asset:video});run({type:"addAsset",asset:voice});
   const scriptRevision=repo.snapshot().film.scriptRevision;
   run({type:"setFilmOutline",outline:{id:"o",scriptRevision,scenes:[{id:"s",episodeId:"e",title:"场景"}],entities:[{id:"actor",kind:"character",name:"甲"}],beats:[{id:"beat",sceneId:"s",kind:"dialogue",text:"你好世界。",speakerId:"actor",sourceStart:0,sourceEnd:text.length}]}});
   run({type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots:[{id:"shot",sceneId:"s",title:"对白",beatIds:["beat"],lines:[{beatId:"beat",speakerId:"actor",text:"你好世界。"}],durationTick:480000,referenceEntityIds:["actor"]}]}});
   run({type:"adoptDirectorProposal",proposalId:"p"});
   const take={id:"take",shotId:"shot",assetId:video.id,scriptRevision,outlineId:"o",proposalId:"p",referenceCandidateIds:[],sourceInTick:0,sourceOutTick:480000};run({type:"addShotTake",take});
   run({type:"adoptShotTake",takeId:take.id,timeline:{...empty,audioMode:"tracks",tracks:[{id:"v",kind:"video",clips:[{id:"picture",shotId:"shot",takeId:"take",assetId:video.id,sourceInTick:0,sourceOutTick:480000,timelineStartTick:0}]},{id:"voice",kind:"audio",clips:[{id:"voice-clip",assetId:voice.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:8000}]}]}});
   run({type:"setEpisodeSubtitles",episodeId:"e",document:{version:1,language:"zh-CN",lines:[{id:"line",beatId:"beat",shotId:"shot",takeId:"take",originClipId:"picture",videoAssetId:video.id,sourceInTick:0,sourceOutTick:480000,sourceText:"你好世界。",variants:[{language:"zh-CN",text:"你好世界。",revision:0,manual:true,voice:{assetId:voice.id,sourceInTick:0,sourceOutTick:240000}}]}]}});
   const binding=prepareSpeechEvidenceBinding(repo.snapshot(),{lineId:"line",language:"zh-CN",audioClipId:"voice-clip"});
   const evidence=parseSpeechEvidence({id:"interactions/injected-test-only",model:TRANSCRIBE_MODEL,status:"completed",steps:[{type:"model_output",content:[{type:"text",text:"你好世界。",annotations:[{type:"word_info",text:"你好",speaker:"fixture-speaker",start_offset:"0.100s",end_offset:"0.400s"},{type:"word_info",text:"世界",speaker:"fixture-speaker",start_offset:"0.500s",end_offset:"0.900s"},{type:"word_info",text:"。",speaker:"fixture-speaker"}]}]}]}, {audioSha256:binding.voiceSha256,placement:binding.placement,sampleRate:24000,sampleCount:24000,requestedModel:TRANSCRIBE_MODEL,expectedTurns:binding.expectedTurns,diarizationRequested:true});
   const result:TranscriptionResult={kind:"candidate",requestId:hash("injected fixture"),responseId:evidence.responseId,evidence};
   const saved=repo.saveSpeechEvidence(binding,result,{request_id:result.requestId,target_revision:binding.bindingId,response_id:result.responseId,state:"candidate",model:TRANSCRIBE_MODEL,model_version:TRANSCRIBE_MODEL});
   const before=repo.snapshot();
   const [record]=listSpeechReview(repo,"line");expect(record).toMatchObject({status:"current",lineId:"line",timingStatus:"partial",characterId:"actor",words:[{text:"你好",startTick:32000,endTick:104000},{text:"世界",startTick:128000,endTick:224000},{text:"。",startTick:null,endTick:null}]});
   expect(record).not.toHaveProperty("result");expect(listSpeechReview(repo,"other")).toEqual([]);
   const choose={recordId:saved.recordId,lineId:"line",wordIndexes:[0],characterId:"actor"};
   expect(suggestSpeechReview(repo,choose)).toMatchObject({review:"suggestion-only",startTick:32000,endTick:104000,recognizedWords:["你好"]});
   expect(()=>suggestSpeechReview(repo,{...choose,wordIndexes:[0,1]})).toThrow();expect(()=>suggestSpeechReview(repo,{...choose,wordIndexes:[0,2]})).toThrow();expect(()=>suggestSpeechReview(repo,{...choose,wordIndexes:[1,2]})).toThrow();
   expect(()=>suggestSpeechReview(repo,{...choose,characterId:"fixture-speaker"})).toThrow();expect(()=>suggestSpeechReview(repo,{...choose,lineId:"other"})).toThrow();expect(repo.snapshot()).toEqual(before);
   run({type:"selectEpisode",episodeId:"e2",initialTimeline:empty});expect(listSpeechReview(repo)).toEqual([]);expect(()=>suggestSpeechReview(repo,choose)).toThrow();
   repo.undo(repo.snapshot().revision,"undo-episode");expect(listSpeechReview(repo)[0]?.status).toBe("current");
   run({type:"editScript",scriptText:text+"\n转身。"});expect(listSpeechReview(repo)[0]?.status).toBe("stale");expect(()=>suggestSpeechReview(repo,choose)).toThrow();
   repo.undo(repo.snapshot().revision,"undo-script");expect(listSpeechReview(repo)[0]?.status).toBe("current");
  }finally{repo.close();if(!retain)rmSync(root,{recursive:true,force:true});}
 },30000);
});
