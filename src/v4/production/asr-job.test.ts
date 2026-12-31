import { execFileSync } from "node:child_process";
import { mkdtempSync,rmSync,readFileSync,writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe,it,expect,vi } from "vitest";
import { createProject,openProject,type ProjectRepository,type ProjectCommand,type ProjectAsset } from "../core";
import { importMedia,type MediaTools } from "../media";
import { DispatchLedger,type CreditEvidence } from "../providers";
import { TRANSCRIBE_MODEL,type TranscriptionCapability } from "../speech-align";
import type { TimelineDocument } from "../timeline";
import type { SubtitleDocument } from "../subtitles";
import { prepareSpeechAlignmentJob,dispatchSpeechAlignmentJob,type SpeechAlignmentDependencies } from "./asr-job";
const tools:MediaTools={ffmpegPath:process.env.AIVORA_V4_FFMPEG??"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE??"ffprobe"};
const empty:TimelineDocument={version:1,frameRate:{num:30,den:1},width:320,height:180,tracks:[]};
function edit(repo:ProjectRepository<TimelineDocument>,command:ProjectCommand<TimelineDocument>){return repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});}
async function asset(repo:ProjectRepository<TimelineDocument>,path:string):Promise<ProjectAsset>{
 const {id,kind,name,relativePath,sha256,byteLength,durationTick}=await importMedia(path,repo.projectDir,tools);
 const record={id,kind,name,relativePath,sha256,byteLength,durationTick};edit(repo,{type:"addAsset",asset:record});return record;
}
describe("ASR production binding bridge actual approved local WAV with injected official transport",()=>{
 it("checks byte identity at dispatch, exact current placement, persists current/late evidence but never edits subtitle, no grant no POST",async()=>{
  const root=mkdtempSync(join(tmpdir(),"aivora-asr-job-")),dir=join(root,"project");
  const text="你好世界。";let repo=createProject(dir,{title:"测试",scriptText:text,timeline:empty,episodes:[{id:"e",title:"第一集"}]});
  const ledger=new DispatchLedger(join(root,"global.sqlite"));
  try{
   const picture=join(root,"picture.mp4"),audio=join(root,"voice.wav");
   execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","color=black:s=320x180:r=30:d=2","-c:v","libx264","-threads","1",picture]);
   execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","anullsrc=r=24000:cl=mono","-t","1","-c:a","pcm_s16le",audio]);
   const video=await asset(repo,picture),voice=await asset(repo,audio),bytes=readFileSync(audio);
   const scriptRevision=repo.snapshot().film.scriptRevision;
   edit(repo,{type:"setFilmOutline",outline:{id:"o",scriptRevision,scenes:[{id:"s",episodeId:"e",title:"室内"}],entities:[{id:"a",kind:"character",name:"演员"}],beats:[{id:"b",sceneId:"s",kind:"dialogue",text,speakerId:"a",sourceStart:0,sourceEnd:text.length}]}});
   edit(repo,{type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots:[{id:"shot",sceneId:"s",title:"对白",beatIds:["b"],lines:[{beatId:"b",speakerId:"a",text}],durationTick:480000,referenceEntityIds:["a"]}]}});
   edit(repo,{type:"adoptDirectorProposal",proposalId:"p"});
   const take={id:"take",shotId:"shot",assetId:video.id,scriptRevision,outlineId:"o",proposalId:"p",referenceCandidateIds:[],sourceInTick:0,sourceOutTick:480000};
   edit(repo,{type:"addShotTake",take});
   const timeline:TimelineDocument={...empty,audioMode:"tracks",tracks:[
     {id:"v",kind:"video",clips:[{id:"picture",shotId:"shot",takeId:"take",assetId:video.id,sourceInTick:0,sourceOutTick:480000,timelineStartTick:0}]},
     {id:"voice",kind:"audio",clips:[{id:"voice-clip",assetId:voice.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:8000}]},
   ]};
   edit(repo,{type:"adoptShotTake",takeId:take.id,timeline});
   const doc:SubtitleDocument={version:1,language:"zh",lines:[{id:"line",beatId:"b",shotId:"shot",takeId:"take",originClipId:"picture",videoAssetId:video.id,
     sourceInTick:0,sourceOutTick:480000,sourceText:text,variants:[{language:"zh",text,revision:1,manual:true,voice:{assetId:voice.id,sourceInTick:0,sourceOutTick:240000}}]}]};
   edit(repo,{type:"setEpisodeSubtitles",episodeId:"e",document:doc});
   const cap:TranscriptionCapability={scope:{provider:"google",accountId:"fixture",credentialRevision:"1",billingScope:"fixture",remoteProjectId:"fixture",model:TRANSCRIBE_MODEL,modelVersion:TRANSCRIBE_MODEL,apiVersion:"v1beta"},task:"transcription",sourceUrl:"https://aistudio.google.com/docs/transcribe",checkedAt:0,expiresAt:5000,status:"verified",wordTimestamps:true,diarization:true};
   const input={lineId:"line",language:"zh",audioClipId:"voice-clip",diarization:true,languageCodes:["zh"]};
   const job=await prepareSpeechAlignmentJob(repo,cap,input,tools,undefined,1000);
   const raw={id:"response",model:TRANSCRIBE_MODEL,status:"completed",steps:[{type:"model_output",content:[{type:"text",text,annotations:[
     {type:"word_info",text:"你好",speaker:"spk:7",start_offset:"0.100s",end_offset:"0.400s"},
     {type:"word_info",text:"世界",speaker:"spk:7",start_offset:"0.500s",end_offset:"0.900s"}
   ]}]}]};
   let late=false;
   const transport=vi.fn(async(_url:string,_init:RequestInit)=>{
     // Actual text-only manual edit detaches the earlier voice binding, retaining its asset and placement.
     if(late)edit(repo,{type:"setEpisodeSubtitles",episodeId:"e",document:{...doc,lines:[{...doc.lines[0]!,variants:[{...doc.lines[0]!.variants[0]!,text:"另一个人工版本",revision:2,voice:undefined}]}]}});
     return Response.json({...raw,id:late?"late-response":"response"});
   });
   const proof:CreditEvidence={requestId:job.request.id,billingScope:"fixture",proofId:"fixture",availableMicrosUsd:100,boundMicrosUsd:10,expiresAt:2000,funding:"provider-enforced-credits-only"};
   const deps:SpeechAlignmentDependencies={ledger,currentCapability:()=>cap,approval:{requestId:job.request.id,maxMicrosUsd:10,expiresAt:2000},resolveCredential:()=>"fixture",transport,timeoutMs:1000,now:()=>1000};
   await expect(dispatchSpeechAlignmentJob(repo,job,deps)).rejects.toThrow("赠金");expect(transport).not.toHaveBeenCalled();
   const managed=repo.resolveAssetPath(voice.id);writeFileSync(managed,Buffer.alloc(bytes.length,7));
   await expect(dispatchSpeechAlignmentJob(repo,job,{...deps,verifyCreditOnly:()=>proof})).rejects.toThrow("当前后端");
   expect(transport).not.toHaveBeenCalled();writeFileSync(managed,bytes);
   const before=repo.snapshot();
   const saved=await dispatchSpeechAlignmentJob(repo,job,{...deps,verifyCreditOnly:()=>proof});
   expect(saved.status).toBe("current");expect(saved.result.evidence.speakerIdentity).toBe("unverified");
   expect(saved.result.evidence.timingStatus).toBe("word-evidence");expect(repo.snapshot()).toEqual(before);
   const request=JSON.parse(String(transport.mock.calls[0]![1].body));
   expect(Buffer.from(request.input[0].data,"base64")).toEqual(bytes);expect(JSON.stringify(request)).not.toContain(text);
   expect(request.generation_config.transcription_config.mode).toEqual({type:"verbatim",timestamp_granularities:["word"],diarization_mode:"speaker"});
   repo.close();repo=openProject(dir);expect(repo.listSpeechEvidence()).toEqual([saved]);
   const suggestion=repo.suggestStoredSpeechCue(saved.recordId,{wordIndexes:[0,1],characterId:"a"});
   expect(suggestion).toMatchObject({review:"suggestion-only",startTick:32000,endTick:224000,observedSpeakerLabel:"spk:7"});
   await expect(dispatchSpeechAlignmentJob(repo,job,{...deps,verifyCreditOnly:()=>proof})).rejects.toThrow();expect(transport).toHaveBeenCalledTimes(1);
   const next=await prepareSpeechAlignmentJob(repo,cap,input,tools,undefined,1000);late=true;
   const stale=await dispatchSpeechAlignmentJob(repo,next,{...deps,approval:{...deps.approval!,requestId:next.request.id},verifyCreditOnly:()=>({...proof,requestId:next.request.id})});
   expect(stale.status).toBe("stale");expect(stale.review).toBe("unreviewed");
   expect(repo.listSpeechEvidence().map(e=>e.status)).toEqual(["stale","stale"]);
   const revised=repo.snapshot();
   expect(revised.production.subtitleDocuments[0]?.document.lines[0]?.variants[0]).toEqual(
     {language:"zh",text:"另一个人工版本",manual:true,revision:2});
   expect(revised.timeline).toEqual(timeline);
   expect(revised.assets).toEqual(before.assets);expect(readFileSync(repo.resolveAssetPath(voice.id))).toEqual(bytes);
   expect(transport).toHaveBeenCalledTimes(2);
  }finally{repo.close();ledger.close();rmSync(root,{recursive:true,force:true});}
 },30000);
});
