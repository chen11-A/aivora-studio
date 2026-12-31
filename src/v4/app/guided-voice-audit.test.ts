import {describe,it,expect} from "vitest";
import {existsSync,mkdtempSync,rmSync,readFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID,createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {createProject,openProject,prepareSpeechEvidenceBinding,type ProjectCommand,type ProjectAsset} from "../core";
import {parseSpeechEvidence,TRANSCRIBE_MODEL,type TranscriptionResult} from "../speech-align";
import {importMedia,probeMedia} from "../media";
import {compileTimeline,type TimelineDocument} from "../timeline";
import {compileSubtitles,type SubtitleDocument} from "../subtitles";
import {stageGuideBasis,exportStageGuide} from "../stage-export";
import {sampleStageFrame} from "../stage";
import type {ShotTake} from "../production/types";
import type {WorkerRequest,WorkerResponse,WorkerEnvelope,WorkerEvent,RevisionEdit} from "./contracts";

const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
const tick=10000,firstDuration=96*tick,neighborDuration=24*tick;
const empty:TimelineDocument={version:1,width:640,height:360,frameRate:{num:24,den:1},audioMode:"tracks",tracks:[]};
const scriptText="甲：走吧。\n他转身。",lineText="走吧。";
function ff(args:string[]){const r=spawnSync(tools.ffmpegPath,["-nostdin","-v","error","-threads","1","-filter_threads","1",...args],{maxBuffer:8*1024*1024,windowsHide:true});if(r.status!==0)throw r.error??Error(r.stderr.toString());return r.stdout;}
async function openTransport(){
 let onRequest!:(event:{data:WorkerEnvelope})=>void,answer!:(r:WorkerEvent)=>void;
 const key=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof onRequest)=>{onRequest=fn;},postMessage:(r:WorkerEvent)=>{if(!("ready" in r))answer(r);}}});
 try{await import("./worker");}finally{if(key)Object.defineProperty(process,"parentPort",key);else Reflect.deleteProperty(process,"parentPort");}
 return (request:WorkerRequest)=>new Promise<WorkerResponse>((resolve,reject)=>{const id=randomUUID();answer=r=>{if("ready" in r||r.id!==id)reject(Error("unexpected worker reply"));else if(!r.ok)reject(Error(r.error));else resolve(r.response);};onRequest({data:{id,request}});});
}
let transport:ReturnType<typeof openTransport>|undefined;
async function setup(root:string,appliedVoice:boolean){
 const dir=join(root,"project"),repo=createProject(dir,{title:"guided voice audit",scriptText,episodes:[{id:"e",title:"第一集"}],timeline:empty},compileTimeline);
 const edit=(command:ProjectCommand<TimelineDocument>)=>repo.execute({command,operationId:randomUUID(),expectedRevision:repo.snapshot().revision});
 async function add(path:string){
  const {id,kind,name,relativePath,sha256,byteLength,durationTick}=await importMedia(path,dir,tools);
  const asset:ProjectAsset={id,kind,name,relativePath,sha256,byteLength,durationTick};edit({type:"addAsset",asset});return asset;
 }
 try{
  for(const [name,color,count] of [["old","red",96],["following","green",24],["new","blue",97]] as const){
   ff(["-f","lavfi","-i",`color=c=${color}:s=320x180:r=24`,...(name==="new"?["-vf","drawbox=x=0:y=0:w=iw:h=ih:color=magenta:t=fill:enable=gte(n\\,96)"]:[]),"-frames:v",String(count),"-c:v","libx264","-threads","1","-pix_fmt","yuv420p",join(root,name+".mp4")]);
  }
  // Deliberately non-musical test marker PCM; never pretend these samples are natural speech.
  ff(["-f","lavfi","-i","aevalsrc=0.21:s=24000:d=1","-c:a","pcm_s16le",join(root,"voice.wav")]);
  ff(["-f","lavfi","-i","aevalsrc=0.07|0.07:s=48000:d=1","-c:a","pcm_s16le",join(root,"ambience.wav")]);
  const old=await add(join(root,"old.mp4")),neighbor=await add(join(root,"following.mp4")),fresh=await add(join(root,"new.mp4")),voice=await add(join(root,"voice.wav")),ambience=await add(join(root,"ambience.wav"));
  expect((await probeMedia(join(root,"new.mp4"),tools)).video).toMatchObject({frameCount:97,frameRate:{num:24,den:1},startTick:0});
  const scriptRevision=repo.snapshot().film.scriptRevision;
  edit({type:"setFilmOutline",outline:{id:"o",scriptRevision,scenes:[{id:"scene",episodeId:"e",title:"室内"}],entities:[{id:"actor",kind:"character",name:"甲"}],
   beats:[{id:"talk",sceneId:"scene",kind:"dialogue",text:lineText,speakerId:"actor",sourceStart:0,sourceEnd:5},{id:"exit",sceneId:"scene",kind:"action",text:"他转身。",sourceStart:6,sourceEnd:scriptText.length,characterIds:["actor"]}]}});
  edit({type:"addDirectorProposal",proposal:{id:"p",scriptRevision,outlineId:"o",shots:[
   {id:"shot",sceneId:"scene",title:"对白",beatIds:["talk"],lines:[{beatId:"talk",speakerId:"actor",text:lineText}],durationTick:firstDuration,referenceEntityIds:["actor"]},
   {id:"next",sceneId:"scene",title:"转身",beatIds:["exit"],lines:[],durationTick:neighborDuration,referenceEntityIds:["actor"]}]}});
  edit({type:"adoptDirectorProposal",proposalId:"p"});
  const base={scriptRevision,outlineId:"o",proposalId:"p",referenceCandidateIds:[]};
  const oldTake={...base,id:"old-take",shotId:"shot",assetId:old.id,sourceInTick:0,sourceOutTick:firstDuration};
  const neighborTake={...base,id:"next-take",shotId:"next",assetId:neighbor.id,sourceInTick:0,sourceOutTick:neighborDuration};
  edit({type:"addShotTake",take:oldTake});edit({type:"addShotTake",take:neighborTake});
  const timeline:TimelineDocument={...empty,tracks:[
   {id:"v",kind:"video",clips:[
    {id:"occurrence",shotId:"shot",takeId:oldTake.id,assetId:old.id,sourceInTick:0,sourceOutTick:firstDuration,timelineStartTick:0},
    {id:"following",shotId:"next",takeId:neighborTake.id,assetId:neighbor.id,sourceInTick:0,sourceOutTick:neighborDuration,timelineStartTick:firstDuration}]},
   {id:"environment",kind:"audio",clips:[{id:"ambience",assetId:ambience.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:840000,audioRole:"ambience"}]}]};
  edit({type:"adoptShotTake",takeId:oldTake.id,timeline});edit({type:"adoptShotTake",takeId:neighborTake.id,timeline});
  edit({type:"setSceneStage",stage:{sceneId:"scene",durationTick:firstDuration+neighborDuration,
    objects:[{id:"body",entityId:"actor",shape:"capsule",size:[.6,1.8,.6],keyframes:[{tick:0,position:[0,.9,0],rotation:[0,0,0]}]}],
    cameras:[{id:"camera",name:"镜头",fov:50,keyframes:[{tick:0,position:[0,3,8],target:[0,.8,0]}]}],landmarks:[]},bindings:[
    {clipId:"occurrence",shotId:"shot",assetId:old.id,sceneId:"scene",cameraId:"camera",sourceInTick:0,sourceOutTick:firstDuration,performanceInTick:0,performanceOutTick:firstDuration}]});
  const doc:SubtitleDocument={version:1,language:"zh-CN",lines:[{id:"dialogue",beatId:"talk",shotId:"shot",takeId:oldTake.id,originClipId:"occurrence",videoAssetId:old.id,sourceInTick:240000,sourceOutTick:720000,sourceText:lineText,
   variants:[{language:"zh-CN",text:lineText,revision:0,manual:true,...(appliedVoice?{voice:{assetId:voice.id,sourceInTick:0,sourceOutTick:240000}}:{})},
    {language:"en-US",text:"Let's go.",revision:0,manual:true}]}]};
  edit({type:"setEpisodeSubtitles",episodeId:"e",document:doc});
  return {dir,oldTake,neighborTake,nextTake:{...base,id:"guided-return",shotId:"shot",assetId:fresh.id,sourceInTick:0,sourceOutTick:firstDuration},doc,voice,old,fresh,ambience};
 }finally{repo.close();}
}
describe("isolated P3M F07/F10 cross-boundary evidence",()=>{
 it.each([true,false])("guide candidate / subtitle voice applied=%s",async(appliedVoice)=>{
  const root=mkdtempSync(join(tmpdir(),"aivora-guided-voice-audit-")),oldFont=process.env.AIVORA_V4_SUBTITLE_FONT;
  process.env.AIVORA_V4_SUBTITLE_FONT=resolve("resources/fonts/NotoSansCJK-Regular.ttc");
  const request=await(transport??=openTransport());
  try{
   const seeded=await setup(root,appliedVoice);
   const project=async(r:WorkerRequest)=>{const got=await request(r);if(got.kind!=="project")throw Error("not project");return got.snapshot;};
   let s=await project({kind:"open",directory:seeded.dir});
   const scope=()=>({projectId:s.project.id,revision:s.revision});
   const edit=async(edit:RevisionEdit)=>{s=await project({kind:"edit",...scope(),edit,operationId:randomUUID()});};
   if(appliedVoice)await edit({type:"applySubtitleVoiceTracks"});
   else{
    // The original no-dub fixture has written dialogue over silent video and an
    // ambience-only track. A readable subtitle must not certify audible dialogue.
    const outputPath=join(root,"missing-dialogue.mp4");
    await expect(request({kind:"export",...scope(),outputPath})).rejects.toThrow(/对白.*没有实际参与/);
    expect(existsSync(outputPath)).toBe(false);
    expect(await project({kind:"snapshot"})).toEqual(s);
    // Independent recorded dialogue is valid without applying subtitle voices.
    // This marker exercises timing and preservation only, not speech recognition.
    await edit({type:"addAudio",assetId:seeded.voice.id,timelineStartTick:240000,audioRole:"dialogue",gain:1});
    expect(s.timeline.tracks.some(t=>t.id.startsWith("subtitle-voice:"))).toBe(false);
    expect(compileTimeline(s.timeline).audioSpans.filter(c=>c.role==="dialogue")).toMatchObject([
     {assetId:seeded.voice.id,timelineStartTick:240000,timelineEndTick:480000,gain:1}]);
   }
   // Simulated protocol evidence bound to actual test PCM. Never real speech recognition.
   let wordRecordId:string|undefined;
   if(appliedVoice){
    await request({kind:"close"});
    const store=openProject<TimelineDocument>(seeded.dir,compileTimeline);
    try{
     const binding=prepareSpeechEvidenceBinding(store.snapshot(),{lineId:"dialogue",language:"zh-CN",audioClipId:"subtitle-voice-clip:dialogue"});
     const evidence=parseSpeechEvidence({id:"interactions/injected-only",model:TRANSCRIBE_MODEL,status:"completed",steps:[
      {type:"model_output",content:[{type:"text",text:lineText,annotations:[
       {type:"word_info",text:"走",speaker:"synthetic-speaker",start_offset:"0.100s",end_offset:"0.400s",start_index:0,end_index:3},
       {type:"word_info",text:"吧",speaker:"synthetic-speaker",start_offset:"0.500s",end_offset:"0.900s",start_index:3,end_index:6}]}]}]},
      {audioSha256:binding.voiceSha256,placement:binding.placement,sampleRate:24000,sampleCount:24000,requestedModel:TRANSCRIBE_MODEL,expectedTurns:binding.expectedTurns,diarizationRequested:true});
     const result:TranscriptionResult={kind:"candidate",requestId:createHash("sha256").update("local-test-only").digest("hex"),responseId:evidence.responseId,evidence};
     wordRecordId=store.saveSpeechEvidence(binding,result,{request_id:result.requestId,target_revision:binding.bindingId,response_id:result.responseId,state:"candidate",model:TRANSCRIBE_MODEL,model_version:TRANSCRIBE_MODEL}).recordId;
    }finally{store.close();}
    s=await project({kind:"open",directory:seeded.dir});
    await edit({type:"approveWordHighlight",recordId:wordRecordId!,characterId:"actor"});
    expect(s.production.subtitleDocuments[0]?.document.wordHighlightApprovals).toHaveLength(1);
   }
   const range={startFrame:0,endFrame:96},legacyOptions={width:320,height:180,revision:"synthetic-explicit-local-guide",tailHoldFrames:1};
   const options={...legacyOptions,basisVersion:2 as const},plan=compileTimeline(s.timeline);
   const basisSha256=stageGuideBasis(s.stage,plan,range,options);
   const legacyBasis=stageGuideBasis(s.stage,plan,range,legacyOptions);
   const take:ShotTake={...seeded.nextTake,stageGuide:{range,options,basisSha256}};
   const legacy:ShotTake={...seeded.nextTake,id:"legacy-return",stageGuide:{range,options:legacyOptions,basisSha256:legacyBasis}};
   // Register already-produced local test bytes and exact stage binding in SQLite. No provider called.
   await request({kind:"close"});
   const repo=openProject<TimelineDocument>(seeded.dir,compileTimeline);
   try{for(const candidate of [take,legacy])repo.execute({operationId:randomUUID(),expectedRevision:repo.snapshot().revision,command:{type:"addShotTake",take:candidate}});}finally{repo.close();}
   s=await project({kind:"open",directory:seeded.dir});const before=s;
   const doc=()=>s.production.subtitleDocuments[0]!.document,originalDoc=doc();
   expect(stageGuideBasis(before.stage,compileTimeline(before.timeline),range,options)).toBe(basisSha256);
   expect(before.production.takeSelections.find(t=>t.shotId==="shot")?.takeId).toBe(seeded.oldTake.id);
   const output=async(name:string)=>{const path=join(root,name+".mp4");const got=await request({kind:"export",...scope(),outputPath:path});expect(got.kind).toBe("export");return path;};
   function colors(movie:string,frame:number){
    const rgb=ff(["-i",movie,"-vf",`select=eq(n\\,${frame})`,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"]);let white=0,yellow=0;
    for(let i=0;i<rgb.length;i+=3){
     if(rgb[i]!>160&&rgb[i+1]!>160&&rgb[i+2]!>160)white++;
     if(rgb[i]!>160&&rgb[i+1]!>160&&rgb[i+2]!<85)yellow++;
    }return {white,yellow};
   }
   const pcm=(movie:string)=>ff(["-i",movie,"-map","0:a:0","-c:a","pcm_s16le","-f","s16le","-"]);
   const exactRestore=()=>{expect(s.timeline).toEqual(before.timeline);expect(doc()).toEqual(originalDoc);expect(s.production.takes).toEqual(before.production.takes);expect(s.assets).toEqual(before.assets);};
   const confirm=(candidate:ShotTake)=>edit({type:"adoptShotTake",takeId:candidate.id,subtitleReanchorReviewed:true});
   const current=await output("old-export");
   expect(colors(current,35).white).toBeGreaterThan(5);
   if(appliedVoice)expect(colors(current,30).yellow).toBeGreaterThan(5);

   // Ordinary adoption is no longer allowed to discard an active subtitle anchor.
   await expect(edit({type:"adoptShotTake",takeId:take.id})).rejects.toThrow("明确确认");
   expect(await project({kind:"snapshot"})).toEqual(before);
   // Legacy receipt is accepted only on its exact original basis, with the same explicit review.
   await confirm(legacy);expect(doc().lines[0]).toMatchObject({takeId:legacy.id,videoAssetId:legacy.assetId});
   await edit({type:"undo"});exactRestore();

   // Actual stage geometry change invalidates the receipt. Undo restores the original.
   const world=before.stage.worlds[0]!;
   await edit({type:"setSceneStage",stage:{...world,cameras:world.cameras.map(camera=>({...camera,fov:camera.fov+1}))}});
   await expect(confirm(take)).rejects.toThrow("舞台指导依据");
   await edit({type:"undo"});exactRestore();

   // Cut/clock/range evidence stays in the visual digest; an actual trim moves the adjacent cut.
   await edit({type:"trim",clipId:"occurrence",sourceInTick:0,sourceOutTick:840000});
   await expect(confirm(take)).rejects.toThrow("舞台指导依据");
   await edit({type:"undo"});exactRestore();
   expect(stageGuideBasis(before.stage,{...plan,frameRate:{num:30,den:1}},range,options)).not.toBe(basisSha256);
   expect(stageGuideBasis(before.stage,plan,{startFrame:1,endFrame:96},options)).not.toBe(basisSha256);
   expect(stageGuideBasis(before.stage,{...plan,videoSpans:plan.videoSpans.map((span,i)=>i===0?
     {...span,sourceInTick:span.sourceInTick+tick,sourceOutTick:span.sourceOutTick+tick}:span)},range,options)).not.toBe(basisSha256);

   if(appliedVoice){
    // Clearing only an applied audio track must not change any control-video pixels or sample evidence.
    await edit({type:"clearAppliedSubtitleVoiceTracks"});
    const clearedPlan=compileTimeline(s.timeline);
    expect(clearedPlan.videoSpans).toEqual(plan.videoSpans);expect(s.stage).toEqual(before.stage);
    for(let frame=0;frame<96;frame++)expect(sampleStageFrame(s.stage,clearedPlan,frame)).toEqual(sampleStageFrame(before.stage,plan,frame));
    const a=await exportStageGuide(before.stage,plan,range,join(root,"guide-before"),tools,options),
      b=await exportStageGuide(s.stage,clearedPlan,range,join(root,"guide-cleared"),tools,options);
    expect(a.frameCount).toBe(97);expect(b.frames).toEqual(a.frames);
    expect(b.files.control.sha256).toBe(a.files.control.sha256);
    expect(b.basisSha256).toBe(a.basisSha256);
    await expect(confirm(legacy)).rejects.toThrow("舞台指导依据");
    // V2 stays current after the audio-only edit. It may explicitly adopt, but must not apply a non-applied voice.
    await confirm(take);expect(s.timeline.tracks.some(t=>t.id.startsWith("subtitle-voice:"))).toBe(false);
    expect(doc().lines[0]!.variants).toEqual(originalDoc.lines[0]!.variants);
    await expect(output("cleared-voice")).rejects.toThrow(/对白.*没有实际参与/);
    expect(existsSync(join(root,"cleared-voice.mp4"))).toBe(false);
    await edit({type:"undo"});await edit({type:"undo"});exactRestore();
   }

   // Change an independently authored sound's balance through worker, then keep that exact audio in the adoption.
   await edit({type:"setAudioPan",trackId:"environment",clipId:"ambience",pan:.4});
   const mixed=s,originalMix=await output("before-guided-adopt");
   expect(stageGuideBasis(mixed.stage,compileTimeline(mixed.timeline),range,options)).toBe(basisSha256);
   expect(stageGuideBasis(mixed.stage,compileTimeline(mixed.timeline),range,legacyOptions)).not.toBe(legacyBasis);
   const evidence=await request({kind:"observe",...scope(),selection:{purpose:"take-review",takeId:seeded.oldTake.id},outputPath:join(root,"old-observation")});
   if(evidence.kind!=="observation")throw Error("Expected actual old-picture frame evidence");
   const reviewed=await request({kind:"recordHumanObservation",...scope(),observationId:evidence.observationId,text:"仅核对旧合成红色画面",frameIds:[evidence.manifest.frames[0]!.id],findingKind:"fact"});
   if(reviewed.kind!=="recordHumanObservation")throw Error("Expected observation record");
   expect(reviewed.record.status).toBe("current");
   await confirm(take);
   const adopted=s,adoptedDoc=doc(),newLine=adoptedDoc.lines[0]!;
   const history=await request({kind:"listObservations",...scope()});
   if(history.kind!=="observationHistory")throw Error("Expected observation history");
   expect(history.records).toHaveLength(1);expect(history.records[0]).toMatchObject({record:{recordId:reviewed.record.recordId,status:"stale"},manifest:{basis:{targets:[{takeId:seeded.oldTake.id,assetId:seeded.old.id}]}}});
   expect(adopted.revision).toBe(mixed.revision+1);
   expect(newLine.id).not.toBe(originalDoc.lines[0]!.id);
   expect(newLine).toMatchObject({takeId:take.id,videoAssetId:take.assetId,sourceInTick:240000,sourceOutTick:720000});
   expect(newLine.variants).toEqual(originalDoc.lines[0]!.variants);
   expect(adoptedDoc.wordHighlightApprovals??[]).toEqual([]);
   expect(adopted.timeline.tracks.find(t=>t.kind==="video")!.clips[0]).toMatchObject({sourceOutTick:firstDuration,assetId:seeded.fresh.id,takeId:take.id});
   expect(adopted.timeline.tracks.find(t=>t.kind==="video")!.clips[1]).toEqual(mixed.timeline.tracks.find(t=>t.kind==="video")!.clips[1]);
   expect(adopted.timeline.tracks.find(t=>t.id==="environment")).toEqual(mixed.timeline.tracks.find(t=>t.id==="environment"));
   expect(adopted.assets).toEqual(before.assets);expect(adopted.production.takes).toEqual(before.production.takes);
   expect(readFileSync(join(seeded.dir,seeded.voice.relativePath)).equals(readFileSync(join(root,"voice.wav")))).toBe(true);
   expect(readFileSync(join(seeded.dir,seeded.old.relativePath)).equals(readFileSync(join(root,"old.mp4")))).toBe(true);
   expect((await probeMedia(join(seeded.dir,seeded.fresh.relativePath),tools)).video?.frameCount).toBe(97);
   const compiled=compileSubtitles(adoptedDoc,compileTimeline(adopted.timeline));
   expect(compiled.cues[0]).toMatchObject({lineId:newLine.id,text:lineText,startTick:240000,endTick:720000});expect(compiled.issues.some(i=>i.code==="missing-anchor")).toBe(false);
   if(appliedVoice){
    const oldTrack=mixed.timeline.tracks.find(t=>t.id==="subtitle-voice:dialogue")!,
      newTrack=adopted.timeline.tracks.find(t=>t.id==="subtitle-voice:"+newLine.id)!;
    expect(newTrack).toEqual({...oldTrack,id:"subtitle-voice:"+newLine.id,clips:oldTrack.clips.map(c=>({...c,id:"subtitle-voice-clip:"+newLine.id}))});
    const review=await request({kind:"listSpeechReview",...scope()});
    if(review.kind!=="speechReview")throw Error("Expected speech evidence");
    expect(review.records.find(r=>r.recordId===wordRecordId)).toMatchObject({status:"stale",lineId:"dialogue",highlight:{eligible:false,approved:false}});
    expect(review.records.some(r=>r.lineId===newLine.id)).toBe(false);
   }else{
    expect(adopted.timeline.tracks.some(t=>t.id.startsWith("subtitle-voice:"))).toBe(false);
    expect(compileTimeline(adopted.timeline).audioSpans).toEqual(compileTimeline(mixed.timeline).audioSpans);
   }
   const nextMovie=await output("guided-export");
   expect((await probeMedia(nextMovie,tools)).video?.frameCount).toBe(120);
   expect(colors(nextMovie,35).white).toBeGreaterThan(5);
   expect(colors(nextMovie,30).yellow).toBe(0);
   expect(pcm(nextMovie).equals(pcm(originalMix))).toBe(true);
   const pixel=(frame:number)=>ff(["-i",nextMovie,"-vf",`select=eq(n\\,${frame}),scale=1:1`,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"]);
   const last=pixel(95),neighbor=pixel(96);
   expect(last[0]).toBeLessThan(22);expect(last[2]).toBeGreaterThan(180);
   expect(neighbor[1]).toBeGreaterThan(90);expect(neighbor[0]).toBeLessThan(22);
   // Stage is still a historical source-bound rehearsal, not proof of the new performance.
   expect(sampleStageFrame(adopted.stage,compileTimeline(adopted.timeline),36)).toBeNull();
   await request({kind:"close"});s=await project({kind:"open",directory:seeded.dir});expect(s.timeline).toEqual(adopted.timeline);expect(doc()).toEqual(adoptedDoc);
   await edit({type:"undo"});expect(s.timeline).toEqual(mixed.timeline);expect(doc()).toEqual(originalDoc);
   await edit({type:"redo"});expect(s.timeline).toEqual(adopted.timeline);expect(doc()).toEqual(adoptedDoc);
   await edit({type:"undo"});await edit({type:"undo"});exactRestore();
   console.log(JSON.stringify({appliedVoice,frames:120,exactOriginalPcm:true,retainedWhite:colors(nextMovie,35).white,staleWordApproval:appliedVoice,undoRedoReopen:true,legacyExactOnly:true,visualStaleness:true}));
  }finally{await request({kind:"close"});if(oldFont===undefined)delete process.env.AIVORA_V4_SUBTITLE_FONT;else process.env.AIVORA_V4_SUBTITLE_FONT=oldFont;rmSync(root,{recursive:true,force:true});}
 },60000);
});
