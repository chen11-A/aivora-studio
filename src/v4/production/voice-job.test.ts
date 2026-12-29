import { execFileSync } from "node:child_process";
import { mkdtempSync,rmSync,readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { describe,it,expect,vi } from "vitest";
import { createProject,openProject,suggestGeneratedVoiceSource,type ProjectRepository,type ProjectCommand } from "../core";
import { proposeDirector } from "../director";
import { DispatchLedger,type ModelCapability,type CreditEvidence } from "../providers";
import type { TimelineDocument } from "../timeline";
import { importMedia,type MediaTools } from "../media";
import type { SubtitleDocument } from "../subtitles";
import { prepareVoiceJob,dispatchVoiceJob,type VoiceJobDependencies } from "./voice-job";
const tools:MediaTools={ffmpegPath:process.env.AIVORA_V4_FFMPEG??"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE??"ffprobe"};
const timeline:TimelineDocument={version:1,frameRate:{num:30,den:1},width:640,height:360,tracks:[]};
function edit(repo:ProjectRepository<TimelineDocument>,command:ProjectCommand<TimelineDocument>){return repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});}
describe("selected dialogue TTS actual WAV and persistent evidence (no real network)",()=>{
 it("binds original line and approved voice, denies unknown grant, persists real decoded source across reopen and Undo, never places audio",async()=>{
  const root=mkdtempSync(join(tmpdir(),"aivora-voice-job-")),dir=join(root,"project");
  const text="走吧。";let repo=createProject(dir,{title:"测试",scriptText:text,timeline,episodes:[{id:"e",title:"第一集"}]});const ledger=new DispatchLedger(join(root,"global.sqlite"));
  try{
   const outline={id:"o",scriptRevision:repo.snapshot().film.scriptRevision,scenes:[{id:"s",episodeId:"e",title:"室内"}],
    entities:[{id:"a",kind:"character" as const,name:"演员"}],beats:[{id:"b",sceneId:"s",kind:"dialogue" as const,text,speakerId:"a",sourceStart:0,sourceEnd:text.length}]};
   edit(repo,{type:"setFilmOutline",outline});const proposal=proposeDirector(outline,{id:"plan",frameRate:timeline.frameRate});
   edit(repo,{type:"addDirectorProposal",proposal});edit(repo,{type:"adoptDirectorProposal",proposalId:proposal.id});
   const model="gemini-3.8-flash-tts",cap:ModelCapability={scope:{provider:"google",accountId:"fixture",credentialRevision:"1",billingScope:"fixture",remoteProjectId:"fixture",model,modelVersion:model,apiVersion:"v1beta"},task:"speech",sourceUrl:"https://aistudio.google.com/docs/speech-generation",checkedAt:0,expiresAt:5000,status:"verified",speechVoices:["Kore"]};
   const input={shotId:proposal.shots[0]!.id,beatId:"b",voice:"Kore",style:"平静，稍慢"};
   expect(()=>prepareVoiceJob(repo,cap,{...input,voice:"Unknown"},1000)).toThrow("声线");
   expect(()=>prepareVoiceJob(repo,cap,{...input,subtitle:{lineId:"not-present",language:"en"}},1000)).toThrow("语种");
   const request=prepareVoiceJob(repo,cap,input,1000);
   const path=join(root,"fixture.wav");
   execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","sine=frequency=440:sample_rate=24000:duration=1.5","-ac","1","-c:a","pcm_s16le",path]);
   const bytes=readFileSync(path);
   let corrupt=false;
   const transport=vi.fn(async(_url:string,_init:RequestInit)=>Response.json({id:"response",model,status:"completed",steps:[{type:"model_output",content:[{type:"audio",mime_type:"audio/wav",data:(corrupt?bytes.subarray(0,44):bytes).toString("base64")}]}]}));
   const proof:CreditEvidence={requestId:request.id,billingScope:"fixture",proofId:"fixture",availableMicrosUsd:100,boundMicrosUsd:10,expiresAt:2000,funding:"provider-enforced-credits-only"};
   const deps:VoiceJobDependencies={ledger,currentCapability:()=>cap,approval:{requestId:request.id,maxMicrosUsd:10,expiresAt:2000},resolveCredential:()=>"fixture",transport,timeoutMs:1000,now:()=>1000};
   await expect(dispatchVoiceJob(repo,request,tools,deps)).rejects.toThrow("赠金");expect(transport).not.toHaveBeenCalled();
   const result=await dispatchVoiceJob(repo,request,tools,{...deps,verifyCreditOnly:()=>proof});
   expect(result.kind).toBe("candidate");if(result.kind!=="candidate")throw Error("fixture");
   const recorded=result.candidate;
   expect(recorded.binding).toMatchObject({sourceText:text,spokenText:text,speakerId:"a",proposalId:"plan"});expect(recorded).toMatchObject({sampleRate:24000,sampleCount:36000,disclosure:"AI-generated",review:"unreviewed",status:"current",verified:true,registered:true});
   const body=JSON.parse(String(transport.mock.calls[0]![1].body));
   expect(body.input[0].content[0]).toEqual({type:"text",text,annotations:[{type:"speech_metadata",style:input.style}]});
   expect(body.generation_config.speech_config).toEqual([{voice:"Kore"}]);expect(transport.mock.calls[0]![0]).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
   expect(readFileSync(repo.resolveAssetPath(recorded.asset.id))).toEqual(bytes);expect(recorded.asset.durationTick).toBe(360000);
   expect(suggestGeneratedVoiceSource(recorded)).toEqual({assetId:recorded.asset.id,sourceInTick:0,sourceOutTick:360000});
   expect(repo.snapshot().production.subtitleDocuments).toEqual([]);expect(repo.snapshot().timeline).toEqual(timeline);
   repo.close();repo=openProject(dir);expect(repo.listGeneratedVoiceCandidates()[0]).toEqual(recorded);
   await expect(dispatchVoiceJob(repo,request,tools,{...deps,verifyCreditOnly:()=>proof})).rejects.toThrow();expect(transport).toHaveBeenCalledTimes(1);
   const malformed=prepareVoiceJob(repo,cap,input,1000);corrupt=true;
   await expect(dispatchVoiceJob(repo,malformed,tools,{...deps,approval:{...deps.approval!,requestId:malformed.id},verifyCreditOnly:()=>({...proof,requestId:malformed.id})})).rejects.toThrow();
   expect(repo.listGeneratedVoiceCandidates()).toHaveLength(1);
   repo.undo(repo.snapshot().revision,"undo-adopt");const stale=repo.listGeneratedVoiceCandidates()[0]!;
   expect(stale.status).toBe("stale");expect(stale.verified).toBe(true);expect(stale.registered).toBe(true);
   expect(()=>suggestGeneratedVoiceSource(stale)).toThrow("过期");expect(readFileSync(repo.resolveAssetPath(recorded.asset.id))).toEqual(bytes);expect(ledger.find(request.id)?.state).toBe("candidate");
   repo.redo(repo.snapshot().revision,"redo-adopt");expect(repo.listGeneratedVoiceCandidates()[0]?.status).toBe("current");
   // A deliberately selected translated variant has its own request identity; editing it invalidates preparation.
   const videoPath=join(root,"picture.mp4");
   execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","color=black:s=320x180:r=30:d=2","-c:v","libx264","-threads","1",videoPath]);
   const imported=await importMedia(videoPath,dir,tools);
   const {id,kind,name,relativePath,sha256,byteLength,durationTick}=imported;
   edit(repo,{type:"addAsset",asset:{id,kind,name,relativePath,sha256,byteLength,durationTick}});
   const doc:SubtitleDocument={version:1,language:"en",lines:[{id:"line",beatId:"b",shotId:input.shotId,originClipId:"picture",videoAssetId:id,
     sourceInTick:0,sourceOutTick:durationTick,sourceText:text,variants:[{language:"en",text:"Let's go.",revision:1,manual:true}]}]};
   edit(repo,{type:"setEpisodeSubtitles",episodeId:"e",document:doc});
   const translated=prepareVoiceJob(repo,cap,{...input,subtitle:{lineId:"line",language:"en"}},1000);
   expect(JSON.parse(translated.body).input[0].content[0].text).toBe("Let's go.");
   expect(translated.id).not.toBe(request.id);
   edit(repo,{type:"setEpisodeSubtitles",episodeId:"e",document:{...doc,lines:[{...doc.lines[0]!,variants:[{language:"en",text:"Come on.",revision:2,manual:true}]}]}});
   await expect(dispatchVoiceJob(repo,translated,tools,{...deps,approval:{...deps.approval!,requestId:translated.id},verifyCreditOnly:()=>({...proof,requestId:translated.id})})).rejects.toThrow("当前后端");
   expect(transport).toHaveBeenCalledTimes(2);expect(repo.listGeneratedVoiceCandidates()).toHaveLength(1);

  }finally{repo.close();ledger.close();rmSync(root,{recursive:true,force:true});}
 },30000);
});
