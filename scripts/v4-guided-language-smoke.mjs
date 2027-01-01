// Native Electron user-path smoke. All input is local synthetic picture and non-musical PCM marker tones.
// --worker-fixture checks the same material and assertions through the production worker ONLY;
// it is not native GUI evidence. Native runs click actual renderer controls and save screenshots.
// --visual-native adds visual checks before the unmodified guided-language exercise.
import assert from "node:assert/strict";
import {mkdtemp,mkdir,readFile,writeFile,rm,readdir,stat,cp} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {spawnSync} from "node:child_process";
import {createHash,randomUUID} from "node:crypto";
import {createServer} from "vite";
import {_electron as electron} from "playwright-core";
import {visualChecks} from "./v4-r3-visual-checks.mjs";

const workerOnly=process.argv.includes("--worker-fixture");
const visualNative=process.argv.includes("--visual-native");
if(workerOnly&&visualNative)throw Error("视觉原生验收不能与纯Worker模式同时使用。");
const mode=workerOnly?"worker-fixture-not-gui":"native-electron";
const root=await mkdtemp(join(tmpdir(),"aivora-guided-language-"));
const evidence=resolve("artifacts/v4-smoke",`guided-language-${mode}${visualNative?"-visual":""}-${Date.now()}`);
await mkdir(evidence,{recursive:true});
const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
const ticks=240000,frameTick=10000,first=96*frameTick,second=24*frameTick;
const script="甲：你好。\n他转身。",spoken="你好。",english="Hello.";
const width=640,height=360;
const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
function run(bin,args,input,raw=false){
 const r=spawnSync(bin,args,{input,encoding:raw?null:"utf8",windowsHide:true,timeout:120000,maxBuffer:32*1024*1024});
 if(r.status!==0)throw Error(`${bin}: ${r.error??r.stderr??r.status}`);return r.stdout;
}
const ff=(args,raw=false)=>run(tools.ffmpegPath,["-v","error","-nostdin","-threads","1","-filter_threads","1",...args],undefined,raw);
const probe=path=>JSON.parse(run(tools.ffprobePath,["-v","error","-select_streams","v:0","-count_frames","-show_entries","stream=nb_read_frames,r_frame_rate,width,height,start_time","-of","json",path])).streams[0];
const pcm=path=>ff(["-i",path,"-map","0:a:0","-ar","48000","-ac","2","-c:a","pcm_s16le","-f","s16le","-"],true);
function tone(path,hz,start){
 const bytes=ff(["-ss",String(start),"-i",path,"-t","0.25","-ac","1","-ar","48000","-f","f32le","-"],true);
 let sin=0,cos=0;const n=bytes.length/4;assert.ok(n>=11000);
 for(let i=0;i<n;i++){const v=bytes.readFloatLE(i*4),phase=2*Math.PI*hz*i/48000;sin+=v*Math.sin(phase);cos+=v*Math.cos(phase);}
 return 2*Math.hypot(sin,cos)/n;
}
function pixels(path,frame,scale=false){
 return ff(["-i",path,"-vf",`select=eq(n\\,${frame})${scale?",scale=1:1":""}`,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"],true);
}
function whites(bytes){
 let n=0;for(let i=0;i<bytes.length;i+=3)if(bytes[i]>160&&bytes[i+1]>160&&bytes[i+2]>160)n++;
 return n;
}
function assertTone(path,language){
 const zh=tone(path,710,1.25),en=tone(path,910,1.25),amb=tone(path,1100,3.7);
 assert.ok((language==="zh-CN"?zh:en)>.025,`missing selected voice ${language}: ${zh}/${en}`);
 assert.ok((language==="zh-CN"?en:zh)<.006,`wrong language contaminates ${language}: ${zh}/${en}`);
 assert.ok(amb>.025,"independent ambience lost");
 assert.ok(tone(path,1100,1.25)<.006,"ambience moved into dialogue");
 return {zh,en,ambience:amb};
}
const doc=s=>s.production.subtitleDocuments[0].document;
const owned=s=>s.timeline.tracks.filter(t=>t.id.startsWith("subtitle-voice:"));
const clip=s=>s.timeline.tracks.find(t=>t.kind==="video").clips;
const selected=s=>s.production.takeSelections.find(t=>t.shotId==="shot-a");
const sameProject=(a,b)=>{assert.deepEqual(a.timeline,b.timeline);assert.deepEqual(a.production,b.production);assert.deepEqual(a.assets,b.assets);};
function assertVoice(s,assetId){
 assert.equal(owned(s).length,1);const [voice]=owned(s),[line]=doc(s).lines;
 assert.equal(voice.id,`subtitle-voice:${line.id}`);
 assert.deepEqual(voice.clips,[{id:`subtitle-voice-clip:${line.id}`,assetId,sourceInTick:0,sourceOutTick:ticks,timelineStartTick:ticks,audioRole:"dialogue",gain:1}]);
}
const assertMissing=async path=>{await assert.rejects(stat(path),{code:"ENOENT"});};
const server=await createServer({configFile:false,server:{middlewareMode:true,hmr:false,watch:null}});
const load=path=>server.ssrLoadModule("/src/v4/"+path);
async function seed(){
 const [{createProject},{importMedia},{compileTimeline},{compileVoiceTracks},{stageGuideBasis},{compileAnimatic}]=await Promise.all([
  load("core/index.ts"),load("media/index.ts"),load("timeline/index.ts"),load("subtitles/index.ts"),load("stage-export/index.ts"),load("director/index.ts")]);
 const directory=join(root,"project"),empty={version:1,width,height,frameRate:{num:24,den:1},audioMode:"mixed",tracks:[]};
 const repo=createProject(directory,{title:"P3N 原地重拍双语测试（本地标记声）",scriptText:script,episodes:[{id:"episode",title:"第一集"}],timeline:empty},compileTimeline);
 const edit=command=>repo.execute({operationId:randomUUID(),expectedRevision:repo.snapshot().revision,command});
 async function add(path){const {id,kind,name,relativePath,sha256,byteLength,durationTick}=await importMedia(path,directory,tools);
  const asset={id,kind,name,relativePath,sha256,byteLength,durationTick};edit({type:"addAsset",asset});return asset;}
 try{
  for(const [name,color,count] of [["old","red",96],["neighbor","green",24],["guided","blue",97]]){
   ff(["-f","lavfi","-i",`color=c=${color}:s=320x180:r=24`,...(name==="guided"?["-vf","drawbox=x=0:y=0:w=iw:h=ih:color=magenta:t=fill:enable=gte(n\\,96)"]:[]),"-frames:v",String(count),"-c:v","libx264","-threads","1","-pix_fmt","yuv420p",join(root,name+".mp4")]);
  }
  for(const [name,hz] of [["zh",710],["en",910],["ambience",1100]])ff(["-f","lavfi","-i",`sine=frequency=${hz}:sample_rate=48000:duration=1`,"-c:a","pcm_s16le",join(root,name+".wav")]);
  const old=await add(join(root,"old.mp4")),neighbor=await add(join(root,"neighbor.mp4")),guided=await add(join(root,"guided.mp4")),
    zh=await add(join(root,"zh.wav")),en=await add(join(root,"en.wav")),ambience=await add(join(root,"ambience.wav"));
  assert.equal(Number(probe(join(root,"guided.mp4")).nb_read_frames),97);
  const scriptRevision=repo.snapshot().film.scriptRevision,base={scriptRevision,outlineId:"outline",proposalId:"proposal",referenceCandidateIds:[]};
  edit({type:"setFilmOutline",outline:{id:"outline",scriptRevision,scenes:[{id:"scene",episodeId:"episode",title:"室内"}],
   entities:[{id:"actor",kind:"character",name:"甲"}],beats:[{id:"line-beat",sceneId:"scene",kind:"dialogue",text:spoken,speakerId:"actor",sourceStart:0,sourceEnd:5},
    {id:"action-beat",sceneId:"scene",kind:"action",text:"他转身。",sourceStart:6,sourceEnd:script.length,characterIds:["actor"]}]}});
  edit({type:"addDirectorProposal",proposal:{id:"proposal",scriptRevision,outlineId:"outline",shots:[
   {id:"shot-a",sceneId:"scene",title:"对白镜头",beatIds:["line-beat"],lines:[{beatId:"line-beat",speakerId:"actor",text:spoken}],durationTick:first,referenceEntityIds:["actor"]},
   // 2s is the existing director action-beat minimum. The already edited neighbor below is 1s;
   // its real 24-frame source placement must not move when adopting the first shot.
   {id:"shot-b",sceneId:"scene",title:"邻镜",beatIds:["action-beat"],lines:[],durationTick:2*ticks,referenceEntityIds:["actor"]}]}});
  const planned=repo.snapshot();
  const validatedPlan=compileAnimatic(planned.film.outline,planned.film.proposals[0],empty.frameRate);
  assert.equal(validatedPlan.totalFrames,144); // planning duration is not actual 120-frame edit duration
  edit({type:"adoptDirectorProposal",proposalId:"proposal"});
  const original={...base,id:"old-take",shotId:"shot-a",assetId:old.id,sourceInTick:0,sourceOutTick:first},
    following={...base,id:"neighbor-take",shotId:"shot-b",assetId:neighbor.id,sourceInTick:0,sourceOutTick:second};
  edit({type:"addShotTake",take:original});edit({type:"addShotTake",take:following});
  // Same id==shotId as an ordinary user-selected clip; the re-anchor must retain the occurrence.
  const picture={...empty,tracks:[{id:"v",kind:"video",clips:[
   {id:"shot-a",shotId:"shot-a",takeId:original.id,assetId:old.id,sourceInTick:0,sourceOutTick:first,timelineStartTick:0,audio:{participation:"mute",gain:1}},
   {id:"shot-b",shotId:"shot-b",takeId:following.id,assetId:neighbor.id,sourceInTick:0,sourceOutTick:second,timelineStartTick:first,audio:{participation:"mute",gain:1}}]},
   {id:"environment",kind:"audio",clips:[{id:"ambient",assetId:ambience.id,sourceInTick:0,sourceOutTick:ticks,timelineStartTick:840000,audioRole:"ambience",gain:1}]}]};
  edit({type:"adoptShotTake",takeId:original.id,timeline:picture});edit({type:"adoptShotTake",takeId:following.id,timeline:picture});
  const subtitles={version:1,language:"zh-CN",lines:[{id:"original-line",beatId:"line-beat",shotId:"shot-a",takeId:original.id,originClipId:"shot-a",videoAssetId:old.id,
   sourceInTick:ticks,sourceOutTick:3*ticks,sourceText:spoken,variants:[
    {language:"zh-CN",text:spoken,revision:0,manual:true,voice:{assetId:zh.id,sourceInTick:0,sourceOutTick:ticks}},
    {language:"en-US",text:english,revision:0,manual:true,voice:{assetId:en.id,sourceInTick:0,sourceOutTick:ticks}}]}]};
  edit({type:"setEpisodeSubtitles",episodeId:"episode",document:subtitles});
  edit({type:"replaceTimeline",timeline:{...picture,tracks:[...picture.tracks,...compileVoiceTracks(subtitles,compileTimeline(picture),repo.snapshot().assets)]}});
  edit({type:"setSceneStage",stage:{sceneId:"scene",durationTick:first+second,objects:[{id:"body",entityId:"actor",shape:"capsule",size:[.6,1.8,.6],
    keyframes:[{tick:0,position:[0,.9,0],rotation:[0,0,0]}]}],cameras:[{id:"camera",name:"镜头",fov:50,keyframes:[{tick:0,position:[0,3,8],target:[0,.8,0]}]}],landmarks:[]},
    bindings:[{clipId:"shot-a",shotId:"shot-a",assetId:old.id,sceneId:"scene",cameraId:"camera",sourceInTick:0,sourceOutTick:first,performanceInTick:0,performanceOutTick:first}]});
  const ready=repo.snapshot(),range={startFrame:0,endFrame:96},options={width:320,height:180,revision:"local-synthetic-guide",tailHoldFrames:1,basisVersion:2};
  const returned={...base,id:"guided-take",shotId:"shot-a",assetId:guided.id,sourceInTick:0,sourceOutTick:first,
    stageGuide:{range,options,basisSha256:stageGuideBasis(ready.stage,compileTimeline(ready.timeline),range,options)}};
  edit({type:"addShotTake",take:returned});const initial=repo.snapshot();
  assertVoice(initial,zh.id);assert.equal(selected(initial).takeId,original.id);
  await writeFile(join(evidence,"fixture.json"),JSON.stringify({mode,synthetic:true,frames:{old:96,neighbor:24,guided:97},assets:{old,neighbor,guided,zh,en,ambience}},null,2));
  return {directory,old,neighbor,guided,zh,en,ambience,initial,returned};
 }finally{repo.close();}
}
async function workerDriver(seeded){
 process.env.AIVORA_V4_SUBTITLE_FONT=resolve("resources/fonts/NotoSansCJK-Regular.ttc");
 let onRequest,answer;
 const key=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event,fn)=>{onRequest=fn;},postMessage:r=>{if(!("ready" in r))answer(r);}}});
 try{await load("app/worker.ts");}finally{if(key)Object.defineProperty(process,"parentPort",key);else Reflect.deleteProperty(process,"parentPort");}
 function request(request){const id=randomUUID();return new Promise((resolve,reject)=>{
  answer=r=>r.id!==id?reject(Error("wrong worker reply")):r.ok?resolve(r.response):reject(Error(r.error));
  onRequest({data:{id,request}});
 });}
 const snapshot=async()=>(await request({kind:"snapshot"})).snapshot;
 const scoped=async()=>{const s=await snapshot();return {projectId:s.project.id,revision:s.revision};};
 const edit=async edit=>request({kind:"edit",...await scoped(),operationId:randomUUID(),edit});
 const doExport=async(path,kind="export")=>request({kind,...await scoped(),outputPath:path});
 const open=()=>request({kind:"open",directory:seeded.directory});
 await open();
 return {snapshot,adopt:()=>edit({type:"adoptShotTake",takeId:seeded.returned.id,subtitleReanchorReviewed:true}),
   undo:()=>edit({type:"undo"}),redo:()=>edit({type:"redo"}),reopen:async()=>{await request({kind:"close"});await open();},
   switchLanguage:async language=>{const s=await snapshot();await edit({type:"setEpisodeSubtitles",episodeId:"episode",document:{...doc(s),language}});},
   applyVoice:()=>edit({type:"applySubtitleVoiceTracks"}),exportMovie:path=>doExport(path),
   blockedExport:async path=>{await assert.rejects(doExport(path),/已应用字幕配音/);await assertMissing(path);},
   exportSrt:path=>doExport(path,"subtitleExport"),
   bundle:async outputPath=>{await request({kind:"portableDelivery",...await scoped(),languages:["zh-CN","en-US"],outputPath});return outputPath;},
   close:()=>request({kind:"close"})};
}
async function nativeDriver(seeded){
 const app=await electron.launch({args:["--use-angle=swiftshader",resolve("out-v4/main/index.js")],
   env:{...process.env,AIVORA_V4_USER_DATA:join(root,"profile"),AIVORA_V4_FFMPEG:tools.ffmpegPath,AIVORA_V4_FFPROBE:tools.ffprobePath},timeout:60000});
 let page;const pageErrors=[];
 async function captureFailure(){
  await writeFile(join(evidence,"native-renderer-errors.json"),JSON.stringify(pageErrors,null,2));
  if(!page||page.isClosed())return;
  const details=await page.evaluate(()=>({stage:document.querySelector('nav[aria-label="制作阶段"] button[aria-current]')?.textContent??null,
   cards:document.querySelectorAll(".shot-groups .shot-card").length,panels:document.querySelectorAll(".take-panel").length,
   text:document.body.innerText.slice(0,16000)})).catch(error=>({readError:String(error)}));
  await writeFile(join(evidence,"native-failed-dom.json"),JSON.stringify(details,null,2));
  await page.screenshot({path:join(evidence,"native-failed.png"),timeout:10000}).catch(()=>{});
 }
 try{
  page=await app.firstWindow();page.setDefaultTimeout(60000);
  page.on("pageerror",error=>{const detail=error.stack??error.message;pageErrors.push(detail);console.error("[native renderer error]",detail);});
  const status=text=>page.getByRole("status").filter({hasText:text}).waitFor({timeout:180000});
  const choose=paths=>app.evaluate(({dialog},filePaths)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths});},paths);
  const save=path=>app.evaluate(({dialog},filePath)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath});},path);
  const stage=label=>page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:new RegExp(label)}).click();
  const snapshot=async()=>(await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}))).snapshot; // read-only evidence
  const click=label=>page.getByRole("button",{name:label,exact:true}).click();
  async function editor(){await stage("剪辑");}
  async function candidate(){
   await stage("分镜");
   await page.getByRole("heading",{name:"分镜",exact:true}).waitFor();
   const cards=page.locator(".shot-groups .shot-card");
   await cards.first().waitFor();assert.equal(await cards.count(),2);
   const card=cards.first();
   await card.getByRole("combobox",{name:"对白镜头 采用视频",exact:true}).waitFor();
   const panel=card.locator(":scope > details.take-panel");
   if(await panel.getAttribute("open")===null)await panel.locator(":scope > summary").click();
   console.log("[native] 已定位首镜候选面板");
   return panel.getByRole("button",{name:"采用并重新定位字幕",exact:true});
  }
  async function subtitles(){
   await editor();const p=page.locator(".subtitle-panel");
   if(await p.getAttribute("open")===null)await p.locator(":scope > summary").click();return p;
  }
  async function adopt(){
   const button=await candidate();await button.waitFor();
   assert.equal(await button.isEnabled(),true);const before=await snapshot();
   const cancelText=page.waitForEvent("dialog");const cancelled=button.click();const dialog=await cancelText;
   assert.match(dialog.message(),/重新定位 1 条现有字幕/);await dialog.dismiss();await cancelled;
   assert.deepEqual(await snapshot(),before); // real JS confirm cancelled; no IPC edit
   const confirm=page.waitForEvent("dialog");const accepted=button.click();await(await confirm).accept();await accepted;
   await status("采用候选并重新定位字幕完成");console.log("[native] 确认采用并重定位成功，取消分支未修改");
   await page.screenshot({path:join(evidence,"01-adopted-candidate.png")});
  }
  async function reopen(){await click("关闭工程");await status("工程已关闭");await click("重新打开");await status("恢复工程完成");console.log("[native] 关闭和重新打开工程成功");}
  async function switchLanguage(language){
   const p=await subtitles();await p.getByRole("combobox",{name:"字幕烧录语言"}).selectOption(language);await status("切换字幕语言完成");
  }
  async function applyVoice(){
   const p=await subtitles();const confirm=page.waitForEvent("dialog"),applying=p.getByRole("button",{name:"应用当前语种配音轨"}).click();
   await(await confirm).accept();await applying;await status("应用当前语种配音轨完成");
   await page.screenshot({path:join(evidence,`voice-${doc(await snapshot()).language}.png`)});
  }
  async function exportMovie(path){await editor();await save(path);await click("导出 MP4");await status(path);console.log("[native] MP4 导出",path);}
  async function blockedExport(path){await editor();await save(path);await click("导出 MP4");await status("已应用字幕配音");await assertMissing(path);}
  async function exportSrt(path){const p=await subtitles();await save(path);await p.getByRole("button",{name:"导出当前语言 SRT"}).click();await status(path);}
  async function bundle(outputPath){
   await editor();const panel=page.locator(".portable-panel");if(await panel.getAttribute("open")===null)await panel.locator(":scope > summary").click();
   for(const language of ["zh-CN","en-US"])await panel.getByRole("checkbox",{name:`选择交付语种 ${language}`}).check();
   const parent=join(root,"delivery-parent");await mkdir(parent);await choose([parent]);await panel.getByRole("button",{name:"导出所选语种交付包"}).click();
   await status("可移植多语言交付包已导出");await panel.getByTestId("portable-delivery-result").screenshot({path:join(evidence,"02-delivery.png")});
   const names=(await readdir(parent)).filter(name=>name.startsWith("AIVORA-delivery-"));assert.equal(names.length,1);return join(parent,names[0]);
  }
  await choose([seeded.directory]);await click("打开工程");await status("打开工程完成");
  const resize=(width,height,content,apply=true)=>app.evaluate(({BrowserWindow},o)=>{
   const window=BrowserWindow.getAllWindows()[0];
   if(o.apply){
    if(o.content)window.setContentSize(o.width,o.height);
    else{
     window.setSize(o.width,o.height);
     // A fractional-DPI frame can round the non-client border outward.
     // Compensate through Electron's content bounds and still measure the
     // exact native outer dimensions twice. Do not change the system DPI.
     if(process.platform==="win32"){
      const [w,h]=window.getSize(),[cw,ch]=window.getContentSize();
      if(w!==o.width||h!==o.height)window.setContentSize(cw+o.width-w,ch+o.height-h);
     }
    }
   }
   return {outer:window.getSize(),content:window.getContentSize(),min:window.getMinimumSize()};
  },{width,height,content,apply});
  return {snapshot,visual:()=>visualChecks({page,resize,snapshot,evidence,mode,sameProject,frameTick,clip,pageErrors}),adopt,undo:async()=>{await click("撤销");await status("撤销完成");},redo:async()=>{await click("重做");await status("重做完成");},
    reopen,switchLanguage,applyVoice,exportMovie,blockedExport,exportSrt,bundle,captureFailure,
    rendererErrors:()=>pageErrors.slice(),close:()=>app.close()};
 }catch(error){await captureFailure().catch(()=>{});await app.close();throw error;}
}
async function exercise(driver,seeded){
 const original=await driver.snapshot();sameProject(original,seeded.initial);assertVoice(original,seeded.zh.id);
 const outputs=Object.fromEntries(["before-zh","guided-zh","guided-en","guided-back-zh"].map(name=>[name,join(evidence,name+".mp4")]));
 await driver.exportMovie(outputs["before-zh"]);
 await driver.adopt();let adopted=await driver.snapshot();const line=doc(adopted).lines[0];
 assert.equal(adopted.revision,original.revision+1);assert.equal(selected(adopted).takeId,seeded.returned.id);
 assert.notEqual(line.id,doc(original).lines[0].id);
 assert.deepEqual(line,{...doc(original).lines[0],id:line.id,takeId:seeded.returned.id,videoAssetId:seeded.guided.id});
 assert.deepEqual(clip(adopted)[0],{...clip(original)[0],assetId:seeded.guided.id,takeId:seeded.returned.id});
 assert.deepEqual(clip(adopted)[1],clip(original)[1]);
 assert.deepEqual(adopted.assets,original.assets);assert.deepEqual(adopted.production.takes,original.production.takes);
 assert.deepEqual(adopted.timeline.tracks.find(t=>t.id==="environment"),original.timeline.tracks.find(t=>t.id==="environment"));assertVoice(adopted,seeded.zh.id);
 await driver.reopen();sameProject(await driver.snapshot(),adopted);
 // Reopened real history must restore the old take/line, then redo the same deterministic anchor.
 await driver.undo();sameProject(await driver.snapshot(),original);
 await driver.redo();sameProject(await driver.snapshot(),adopted);
 await driver.exportMovie(outputs["guided-zh"]);
 await driver.exportSrt(join(evidence,"guided-zh.srt"));assert.match(await readFile(join(evidence,"guided-zh.srt"),"utf8"),/你好。/u);
 await driver.switchLanguage("en-US");const switched=await driver.snapshot();
 assert.equal(doc(switched).language,"en-US");assert.deepEqual(owned(switched),owned(adopted)); // language choice alone does not silently replace voice
 await driver.blockedExport(join(evidence,"must-not-export-wrong-voice.mp4"));
 sameProject(await driver.snapshot(),switched);
 await driver.applyVoice();assertVoice(await driver.snapshot(),seeded.en.id);
 await driver.exportMovie(outputs["guided-en"]);await driver.exportSrt(join(evidence,"guided-en.srt"));
 assert.match(await readFile(join(evidence,"guided-en.srt"),"utf8"),/Hello\./);
 await driver.switchLanguage("zh-CN");await driver.applyVoice();assertVoice(await driver.snapshot(),seeded.zh.id);
 await driver.exportMovie(outputs["guided-back-zh"]);
 const final=await driver.snapshot();assert.deepEqual(doc(final),doc(adopted));assert.deepEqual(final.timeline,adopted.timeline);assert.deepEqual(final.assets,original.assets);
 assert.ok(pcm(outputs["before-zh"]).equals(pcm(outputs["guided-zh"])));
 assert.ok(pcm(outputs["guided-zh"]).equals(pcm(outputs["guided-back-zh"])));
 const measurements={};
 for(const [name,path] of Object.entries(outputs)){
  const p=probe(path);assert.equal(Number(p.nb_read_frames),120);assert.equal(p.r_frame_rate,"24/1");assert.equal(p.width,width);assert.equal(p.height,height);
  const tail=pixels(path,95,true),next=pixels(path,96,true);assert.ok(next[1]>90&&next[0]<22&&next[2]<22);
  if(name==="before-zh")assert.ok(tail[0]>180&&tail[2]<22);else assert.ok(tail[2]>180&&tail[0]<22); // no magenta generation-only tail
  const language=name==="guided-en"?"en-US":"zh-CN",actual=pixels(path,35);assert.equal(actual.length,width*height*3);assert.ok(whites(actual)>20);
  measurements[name]={frames:120,tone:assertTone(path,language),whitePixels:whites(actual),lastFrame:[...tail],neighbor:[...next],pcmSha256:hash(pcm(path))};
 }
 assert.equal(pixels(outputs["guided-zh"],35).equals(pixels(outputs["guided-en"],35)),false,"actual subtitle pixels must change by language");
 const packagePath=await driver.bundle(join(root,"portable-delivery")),manifest=JSON.parse(await readFile(join(packagePath,"manifest.json"),"utf8"));
 assert.equal(manifest.variants.length,2);assert.equal(manifest.pictures.length,1);
 const packageTones={};
 for(const variant of manifest.variants){
  assert.equal(variant.format.frames,120);assert.equal(variant.samples48k,240000);assert.equal(variant.voiceEvidence.verifiedPlacements,1);
  assert.equal(variant.voiceEvidence.spokenContentVerified,false);
  for(const f of [variant.mp4,variant.pcmMix,variant.srt,variant.ass])assert.equal(hash(await readFile(join(packagePath,f.path))),f.sha256);
  const srt=await readFile(join(packagePath,variant.srt.path),"utf8");
  assert.match(srt,variant.language==="zh-CN"?/你好。/u:/Hello\./);
  packageTones[variant.language]=assertTone(join(packagePath,variant.pcmMix.path),variant.language);
 }
 sameProject(await driver.snapshot(),final);
 await cp(packagePath,join(evidence,"portable-delivery"),{recursive:true});
 for(const [asset,name] of [[seeded.old,"old.mp4"],[seeded.guided,"guided.mp4"],[seeded.zh,"zh.wav"],[seeded.en,"en.wav"]]){
   assert.equal(hash(await readFile(join(seeded.directory,asset.relativePath))),hash(await readFile(join(root,name))));
 }
 assert.equal(Number(probe(join(seeded.directory,seeded.guided.relativePath)).nb_read_frames),97);
 const rendererErrors=driver.rendererErrors?.()??[];assert.deepEqual(rendererErrors,[]);
 return {ok:true,mode,nativeWindow:!workerOnly,rendererErrors,providerGeneration:false,adoptedLineId:line.id,sourceCandidateFrames:97,outputFrames:120,
  undoRedoReopen:true,explicitLanguageReapply:true,rejectedWrongVoiceExport:true,pcmUnchanged:true,measurements,packageTones};
}
let driver;
try{
 const seeded=await seed();
 driver=workerOnly?await workerDriver(seeded):await nativeDriver(seeded);
 const visual=visualNative?await driver.visual():undefined;
 const result=await exercise(driver,seeded);
 if(visual)result.visualNativeVerified=visual.ok;
 await writeFile(join(evidence,"result.json"),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}catch(error){await driver?.captureFailure?.().catch(()=>{});await writeFile(join(evidence,"failure.json"),JSON.stringify({ok:false,mode,nativeDriverReady:!workerOnly&&!!driver,error:String(error.message??error)},null,2));throw error;
}finally{if(driver)await driver.close();await server.close();await rm(root,{recursive:true,force:true});}
