import {expect,it} from "vitest";
import {mkdtempSync,rmSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createProject,openProject,type ProjectCommand,type ProjectSnapshot} from ".";
import {importMedia,renderPcm} from "../media";
import {runMedia} from "../media/process";
import {compileTimeline,type TimelineDocument} from "../timeline";

const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
const body=({revision:_r,canUndo:_u,canRedo:_d,...rest}:ProjectSnapshot<TimelineDocument>)=>rest;

it("public removal rejects all important scene references and preserves locked footage, dialogue source, stage, history and exact PCM across undo/redo",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"aivora-empty-scene-core-")),project=join(dir,"project");
 const empty:TimelineDocument={version:1,width:64,height:36,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[]};
 const text="甲：停。";
 const scenes=["first-empty","historical","used","last-empty","stage","linked"].map(id=>({id,title:id,episodeId:"e",...(id==="linked"?{locationId:"place"}:{})}));
 scenes.push({id:"other",title:"other",episodeId:"e2"});
 let repo=createProject(project,{title:"实际受保护素材",scriptText:text,episodes:[{id:"e",title:"第一集"},{id:"e2",title:"第二集"}],scenes,timeline:empty},compileTimeline);
 let serial=0;
 const run=(command:ProjectCommand<TimelineDocument>)=>repo.execute({operationId:"op-"+(++serial),expectedRevision:repo.snapshot().revision,command});
 const reject=(sceneId:string,message:string)=>{const before=repo.snapshot();expect(()=>run({type:"removeEmptyScene",sceneId})).toThrow(message);expect(repo.snapshot()).toEqual(before);};
 try{
  const scriptRevision=repo.snapshot().film.scriptRevision;
  const outline=(sceneId:string,id:string)=>({id,scriptRevision,scenes:[{id:sceneId,episodeId:"e",title:sceneId}],entities:[{id:"actor",kind:"character" as const,name:"甲"},{id:"place",kind:"location" as const,name:"场景"}],
   beats:[{id:"b"+id,sceneId,kind:"dialogue" as const,text:"停。",speakerId:"actor",sourceStart:0,sourceEnd:text.length}]});
  run({type:"setFilmOutline",outline:outline("historical","old-outline")});
  run({type:"setFilmOutline",outline:outline("used","new-outline")});
  reject("historical","历史");reject("used","提纲");reject("linked","场景实体");reject("other","当前分集");reject("missing","不存在");
  // Real manually saved 3D stage with no adopted shot still owns its scene.
  run({type:"setSceneStage",stage:{sceneId:"stage",durationTick:240000,objects:[],landmarks:[],cameras:[{id:"camera",name:"机位",fov:50,keyframes:[{tick:0,position:[0,3,6],target:[0,1,0]}]}]}});
  reject("stage","舞台");
  await runMedia(tools.ffmpegPath,["-v","error","-nostdin","-f","lavfi","-i","color=blue:s=64x36:r=30:d=2","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",join(dir,"picture.mp4")]);
  await runMedia(tools.ffmpegPath,["-v","error","-nostdin","-f","lavfi","-i","aevalsrc=0.125|0.125:s=48000:d=1","-c:a","pcm_s16le",join(dir,"voice.wav")]);
  const video=await importMedia(join(dir,"picture.mp4"),project,tools),voice=await importMedia(join(dir,"voice.wav"),project,tools);
  run({type:"addAsset",asset:video});run({type:"addAsset",asset:voice});
  run({type:"addDirectorProposal",proposal:{id:"proposal",scriptRevision,outlineId:"new-outline",shots:[{id:"shot",sceneId:"used",title:"对白",beatIds:["bnew-outline"],lines:[{beatId:"bnew-outline",speakerId:"actor",text:"停。"}],durationTick:480000,referenceEntityIds:["actor"]}]}});
  run({type:"adoptDirectorProposal",proposalId:"proposal"});
  const take={id:"take",shotId:"shot",assetId:video.id,scriptRevision,outlineId:"new-outline",proposalId:"proposal",referenceCandidateIds:[],sourceInTick:0,sourceOutTick:480000};
  run({type:"addShotTake",take});run({type:"adoptShotTake",takeId:"take",timeline:{...empty,tracks:[{id:"v",kind:"video",clips:[{id:"picture",shotId:"shot",takeId:"take",assetId:video.id,sourceInTick:0,sourceOutTick:480000,timelineStartTick:0}]},{id:"voice",kind:"audio",clips:[{id:"voice-clip",assetId:voice.id,sourceInTick:0,sourceOutTick:240000,timelineStartTick:0,audioRole:"dialogue"}]}]}});
  run({type:"setShotLock",shotId:"shot",locked:true});
  run({type:"setEpisodeSubtitles",episodeId:"e",document:{version:1,language:"zh-CN",lines:[{id:"line",beatId:"bnew-outline",shotId:"shot",takeId:"take",originClipId:"picture",videoAssetId:video.id,sourceInTick:0,sourceOutTick:480000,sourceText:"停。",variants:[{language:"zh-CN",text:"停。",revision:0,manual:true,voice:{assetId:voice.id,sourceInTick:0,sourceOutTick:240000}}]}]}});
  run({type:"renameProject",title:"保留此剧名"});
  reject("used","已有镜头");
  const before=repo.snapshot();const oldVideo=readFileSync(repo.resolveAssetPath(video.id)),oldVoice=readFileSync(repo.resolveAssetPath(voice.id));
  const pcm=(name:string)=>renderPcm(compileTimeline(repo.snapshot().timeline),id=>repo.resolveAssetPath(id),join(dir,name),tools);
  const pcmBefore=await pcm("before.wav");
  // The private history mutation remains inaccessible as an arbitrary public command.
  for(const command of [{type:"removeScene",id:"first-empty"},{type:"restoreEmptyScene",scene:scenes[0],index:0}]){
   expect(()=>run(command as ProjectCommand<TimelineDocument>)).toThrow("未知或不允许");
  }
  expect(repo.snapshot()).toEqual(before);
  const removed=run({type:"removeEmptyScene",sceneId:"first-empty"});expect(removed.revision).toBe(before.revision+1);
  const expected={...body(before),scenes:before.scenes.filter(s=>s.id!=="first-empty")};expect(body(removed)).toEqual(expected);
  repo.close();repo=openProject(project,compileTimeline);expect(repo.snapshot()).toEqual(removed);
  const undone=repo.undo(removed.revision,"undo-empty");expect(body(undone)).toEqual(body(before));
  const redone=repo.redo(undone.revision,"redo-empty");expect(body(redone)).toEqual(expected);
  expect((await pcm("after.wav")).sha256).toBe(pcmBefore.sha256);
  expect(readFileSync(repo.resolveAssetPath(video.id))).toEqual(oldVideo);expect(readFileSync(repo.resolveAssetPath(voice.id))).toEqual(oldVoice);
  expect(repo.snapshot().production.takeSelections.find(s=>s.shotId==="shot")?.locked).toBe(true);
  expect(repo.snapshot().film.previousOutlines).toEqual(before.film.previousOutlines);
  console.log(JSON.stringify({removed:"first-empty",originalOrderedScenesRestored:true,onlySceneChanged:true,stageAndOutlineAndHistoryAndShotAndOtherAndLocationReject:true,originalPcmSha:pcmBefore.sha256,lockedAndSubtitlePreserved:true,mediaBytesUnchanged:true,reopenUndoRedo:true}));
 }finally{repo.close();rmSync(dir,{recursive:true,force:true});}
},30000);
