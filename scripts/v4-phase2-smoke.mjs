import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import { mkdtemp,mkdir,readdir,rm,copyFile,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import {join,resolve} from "node:path";
import {spawnSync} from "node:child_process";
import { _electron as electron } from "playwright-core";

const root=await mkdtemp(join(tmpdir(),"aivora-v4-p2-"));
const evidence=resolve("artifacts/v4-smoke/phase2");
await mkdir(evidence,{recursive:true});
const profile=join(root,"profile");
const ffmpeg=process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobe=process.env.AIVORA_V4_FFPROBE||"ffprobe";
const fps=30,clipFrames=225,frameTick=8000,width=160,height=90;
const script="阿宁：你好。\n拿起钥匙。\n阿宁：我来了。\n向门口走。\n阿宁：等等。\n放下钥匙。\n阿宁：再见。\n转身离开。";
const output=join(evidence,`phase2-60s-${Date.now()}.mp4`);
function run(bin,args,input,raw=false){
 const result=spawnSync(bin,args,{input,encoding:raw?null:"utf8",windowsHide:true,timeout:180000,maxBuffer:32*1024*1024});
 if(result.status!==0)throw Error(`${bin}: ${result.error??result.stderr??result.status}`);
 return result.stdout;
}
// Machine-readable burned-in global frame ID, encoded as 11 high-contrast
// blocks. The source is never inferred from UI labels. Every frame differs.
function syntheticFrames(shot){
 const frames=Buffer.alloc(width*height*3*clipFrames);
 for(let f=0;f<clipFrames;f++){
  const code=shot*clipFrames+f+1;
  for(let y=0;y<height;y++)for(let x=0;x<width;x++){
   const block=y>=15&&y<55&&x>=8&&x<140?Math.floor((x-8)/12):-1;
   const bright=block>=0?((code>>block)&1)?235:16:60+shot*16;
   const i=((f*height+y)*width+x)*3;frames[i]=bright;frames[i+1]=bright;frames[i+2]=bright;
  }
 }
 return frames;
}
function decodeMarker(path){
 const image=run(ffmpeg,["-v","error","-i",path,"-vf","scale=160:90:flags=neighbor","-frames:v","1","-f","rawvideo","-pix_fmt","rgb24","-"],undefined,true);
 let code=0;for(let bit=0;bit<11;bit++){const i=(35*width+14+bit*12)*3;if(image[i]>128)code|=1<<bit;}return code;
}
function tc(frame){return [Math.floor(frame/(fps*3600)),Math.floor(frame/(fps*60))%60,Math.floor(frame/fps)%60,frame%fps].map(v=>String(v).padStart(2,"0")).join(":");}
try{
 const sources=[];
 for(let shot=0;shot<8;shot++){
  const path=join(root,`p2-shot-${shot+1}.mp4`);
  run(ffmpeg,["-v","error","-f","rawvideo","-pix_fmt","rgb24","-s",`${width}x${height}`,"-r",String(fps),"-i","-","-f","lavfi","-i",`sine=frequency=${300+shot*40}:duration=7.5:sample_rate=48000`,"-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-c:a","aac","-shortest",path],syntheticFrames(shot));
  sources.push(path);
 }
 const audio=join(root,"independent.wav");
 run(ffmpeg,["-v","error","-f","lavfi","-i","sine=frequency=1030:sample_rate=48000:duration=6","-c:a","pcm_s16le",audio]);
 const app=await electron.launch({args:["--use-angle=swiftshader",resolve("out-v4/main/index.js")],env:{...process.env,AIVORA_V4_USER_DATA:profile,AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe},timeout:60000});
 try{
  const choose=paths=>app.evaluate(({dialog},paths)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:paths});},paths);
  await app.evaluate(({dialog},path)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:path});},output);
  const page=await app.firstWindow();page.setDefaultTimeout(60000);
  const stage=name=>page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:new RegExp(name)}).click();
  const status=text=>page.getByRole("status").filter({hasText:text}).waitFor({timeout:180000});
  await page.getByRole("textbox",{name:"新工程剧名"}).fill("Phase2 60 秒八镜");
  await page.getByRole("combobox",{name:"输出画幅"}).selectOption("360");
  await page.getByRole("button",{name:"创建空工程"}).click();
  await page.getByRole("textbox",{name:"剧本原文"}).fill(script);
  await page.getByRole("button",{name:"保存剧本",exact:true}).click();await status("保存剧本完成");
  await page.getByRole("combobox",{name:"实体种类"}).selectOption("prop");
  await page.getByRole("textbox",{name:"实体名称"}).fill("钥匙");
  await page.getByRole("button",{name:"添加实体",exact:true}).click();
  await page.locator(".beat-row").nth(1).getByRole("checkbox",{name:"钥匙"}).check();
  await page.getByRole("button",{name:"确认故事节拍"}).click();await status("确认故事节拍完成");
  await stage("角色场景");await choose(sources);
  await page.getByRole("button",{name:"导入视频",exact:true}).click();await status("导入视频完成");
  await stage("分镜");
  await page.getByRole("button",{name:"生成本地导演计划"}).click();await status("生成本地导演计划完成");
  await page.getByRole("button",{name:"采用导演计划",exact:true}).click();await status("采用导演计划完成");
  // F07 upstream native entry: plan blocking before adopting any video.
  const plannedSnap=async()=>(await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}))).snapshot;
  const emptyPicture=await plannedSnap();
  assert.equal(emptyPicture.timeline.tracks.find(t=>t.kind==="video").clips.length,0);
  const planningPanel=page.getByTestId("stage-planning-panel");
  await planningPanel.locator("summary").first().click();
  await planningPanel.getByRole("button",{name:"生成场次调度草案",exact:true}).click();
  const plannedSample=planningPanel.getByTestId("planned-stage-sample");
  await plannedSample.waitFor();
  await plannedSample.locator('canvas[data-rendered="true"][data-frame="0"]').waitFor();
  await planningPanel.getByRole("combobox",{name:"调度节拍"}).selectOption({index:1});
  await planningPanel.getByRole("combobox",{name:"调度对象"}).selectOption({label:"阿宁"});
  await planningPanel.getByRole("combobox",{name:"调度目标"}).selectOption({label:"钥匙"});
  await planningPanel.getByRole("button",{name:"在此卡点试排动作",exact:true}).click();
  const eventFrame=Number(await plannedSample.getAttribute("data-frame"));assert.ok(eventFrame>0);
  await plannedSample.locator(`canvas[data-rendered="true"][data-frame="${eventFrame}"]`).waitFor();
  assert.deepEqual(await plannedSnap(),emptyPicture);
  await planningPanel.getByRole("button",{name:"确认保存场次调度",exact:true}).click();await status("保存已确认场次调度完成");
  const approvedStage=await plannedSnap(),world=approvedStage.stage.worlds[0];
  assert.equal(approvedStage.revision,emptyPicture.revision+1);assert.equal(approvedStage.stage.bindings.length,0);
  assert.deepEqual(approvedStage.timeline,emptyPicture.timeline);assert.deepEqual(approvedStage.production,emptyPicture.production);
  assert.deepEqual(approvedStage.assets,emptyPicture.assets);assert.deepEqual(approvedStage.film,emptyPicture.film);
  assert.equal(world.planning.shots.length,8);assert.equal(world.durationTick,emptyPicture.film.proposals.find(p=>p.id===emptyPicture.film.adoptedProposalId).shots.reduce((n,p)=>n+p.durationTick,0));
  const actor=world.objects.find(o=>o.entityId===emptyPicture.film.outline.entities.find(e=>e.name==="阿宁").id);
  assert.ok(actor.keyframes.length>=3);assert.notDeepEqual(actor.keyframes[0].position,actor.keyframes.at(-1).position);
  await plannedSample.screenshot({path:join(evidence,"stage-plan-before-video.png")});
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");
  assert.deepEqual((await plannedSnap()).stage,emptyPicture.stage);
  await page.getByRole("button",{name:"重做",exact:true}).click();await status("重做完成");
  assert.deepEqual((await plannedSnap()).stage,approvedStage.stage);
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");
  assert.deepEqual((await plannedSnap()).stage,emptyPicture.stage);
  await planningPanel.locator("summary").first().click();
  const selects=page.getByRole("combobox",{name:/采用视频/});assert.equal(await selects.count(),8);
  for(let i=0;i<8;i++){await selects.nth(i).selectOption({label:`p2-shot-${i+1}.mp4`});await status("采用镜头完成");}
  await stage("剪辑");assert.equal(await page.getByTestId("timeline-clips").getByRole("button").count(),8);
  const code=page.getByRole("textbox",{name:"主时间码（非丢帧）"});
  const locate=async frame=>{await code.fill(tc(frame));await code.press("Enter");await page.waitForFunction(f=>document.querySelector('[data-testid="current-frame"]')?.getAttribute("data-frame")===String(f),frame);};
  const stageButton=page.getByRole("button",{name:"3D 代理",exact:true});
  const videoButton=page.getByRole("button",{name:"实际视频",exact:true});
  await stageButton.click();await page.getByRole("button",{name:"初始化场次 3D"}).click();await status("初始化场次 3D完成");
  const sample=page.getByTestId("stage-sample");await sample.waitFor();
  const actualCanvas=page.locator('canvas[aria-label="3D 实际代理画面"][data-rendered="true"]');
  await actualCanvas.waitFor();
  const rendererKind=await actualCanvas.getAttribute("data-renderer");assert.ok(["webgl","canvas-perspective"].includes(rendererKind));
  const assertStage=async(frame,sourceTick,performanceTick)=>{
   assert.equal(Number(await sample.getAttribute("data-frame")),frame);
   assert.equal(Number(await sample.getAttribute("data-source-tick")),sourceTick);
   assert.equal(Number(await sample.getAttribute("data-performance-tick")),performanceTick);
   await page.locator(`canvas[aria-label="3D 实际代理画面"][data-rendered="true"][data-frame="${frame}"]`).waitFor();
  };
  const session=(await readdir(profile)).find(name=>name.startsWith("preview-session-"));assert.ok(session);
  const cache=join(profile,session);
  const assertVideo=async(frame,expected)=>{
   const previous=new Set(await readdir(cache));
   await videoButton.click();
   const im=page.getByRole("img",{name:"实际解码预览帧"});
   await page.waitForFunction(f=>{const img=document.querySelector('img[alt="实际解码预览帧"]');return img?.complete&&img.naturalWidth===640&&img.getAttribute("data-frame")===String(f);},frame);
   const added=(await readdir(cache)).filter(name=>name.endsWith(".png")&&!previous.has(name));
   assert.equal(added.length,1,"one actual settled decoded PNG");
   const path=join(cache,added[0]);assert.equal(decodeMarker(path),expected+1,"burned-in decoded frame identity");
   await copyFile(path,join(evidence,`decoded-${frame}.png`));
   await im.screenshot({path:join(evidence,`video-ui-${frame}.png`)});
  };
  const evidenceFrames=[];
  // Every cut: A last and B first; additionally a mid-shot event.
  for(const frame of [112,...Array.from({length:7},(_,i)=>[(i+1)*clipFrames-1,(i+1)*clipFrames]).flat()]){
   await stageButton.click();await locate(frame);await assertStage(frame,(frame%clipFrames)*frameTick,frame*frameTick);
   await sample.screenshot({path:join(evidence,`stage-${frame}.png`)});
   await assertVideo(frame,frame);evidenceFrames.push(frame);
  }
  // Real timeline reorder follows the same placement at a nonzero offset.
  // No new generation, source deletion, or changed director/3D identity.
  const snap=async()=>(await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}))).snapshot;
  const clipsOf=s=>s.timeline.tracks.find(track=>track.kind==="video").clips;
  const beforeReorder=await snap(),baseOrder=clipsOf(beforeReorder).map(clip=>clip.id);
  const [a,b,c,d,e,...rest]=baseOrder,offset=17,originalFrame=2*clipFrames+offset;
  const stable=s=>clipsOf(s).map(({timelineStartTick,...clip})=>clip).sort((x,y)=>x.id.localeCompare(y.id));
  await stageButton.click();await locate(originalFrame);await assertStage(originalFrame,offset*frameTick,originalFrame*frameTick);
  await assertVideo(originalFrame,originalFrame);
  let lastRevision=beforeReorder.revision;
  const moveAndCheck=async(action,frame,order)=>{
   const previous=new Set(await readdir(cache));
   if(typeof action==="string")await page.getByRole("button",{name:action,exact:true}).click();else await action();
   await status("调整镜头顺序完成");
   await page.waitForFunction(f=>{const image=document.querySelector('img[alt="实际解码预览帧"]');
    return document.querySelector('[data-testid="current-frame"]')?.getAttribute("data-frame")===String(f)&&image?.complete&&image.naturalWidth===640&&image.getAttribute("data-frame")===String(f);},frame);
   const next=await snap();assert.equal(next.revision,++lastRevision);assert.deepEqual(clipsOf(next).map(clip=>clip.id),order);
   assert.deepEqual(stable(next),stable(beforeReorder));assert.deepEqual(next.stage,beforeReorder.stage);assert.deepEqual(next.assets,beforeReorder.assets);
   assert.deepEqual(next.film,beforeReorder.film);assert.deepEqual(next.production.takeSelections,beforeReorder.production.takeSelections);
   assert.equal(await page.getByTestId("timeline-clips").locator("button.selected").getAttribute("data-start-frame"),String(frame-offset));
   const added=(await readdir(cache)).filter(name=>name.endsWith(".png")&&!previous.has(name));
   assert.equal(added.length,1,"one actual newly settled decoded frame after reorder");
   assert.equal(decodeMarker(join(cache,added[0])),originalFrame+1);
  };
  await moveAndCheck("← 前移",clipFrames+offset,[a,c,b,d,e,...rest]);
  await moveAndCheck("← 前移",offset,[c,a,b,d,e,...rest]);
  await page.getByRole("spinbutton",{name:"片段目标序位"}).fill("5");
  await moveAndCheck("移动到序位",4*clipFrames+offset,[a,b,d,e,c,...rest]);
  await stageButton.click();await assertStage(4*clipFrames+offset,offset*frameTick,originalFrame*frameTick);
  await page.screenshot({path:join(evidence,"reorder-focus-stage.png")});
  for(let i=0;i<3;i++){await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");}
  const restoredOrder=await snap();assert.deepEqual(restoredOrder.timeline,beforeReorder.timeline);assert.deepEqual(restoredOrder.stage,beforeReorder.stage);

  // Native mouse gestures on the existing V1 clip buttons (no synthetic
  // DOM drag events). First prove the highlighted insertion edge is visible,
  // then drop and reuse the exact frame/one revision/identity assertions.
  lastRevision=restoredOrder.revision;
  await stageButton.click();await locate(originalFrame);await assertStage(originalFrame,offset*frameTick,originalFrame*frameTick);
  await assertVideo(originalFrame,originalFrame);
  const dragClip=async(from,to,edge)=>{
   const row=page.getByTestId("timeline-clips");
   const source=row.getByRole("button").nth(from),target=row.getByRole("button").nth(to);
   await source.scrollIntoViewIfNeeded();await target.scrollIntoViewIfNeeded();
   const sb=await source.boundingBox(),tb=await target.boundingBox();assert.ok(sb&&tb,"real timeline clips are visible");
   assert.equal(await source.getAttribute("draggable"),"true");
   const x=tb.x+tb.width*(edge==="before"?.2:.8),y=tb.y+tb.height/2;
   await page.mouse.move(sb.x+sb.width/2,sb.y+sb.height/2);
   await page.mouse.down();
   try{
    await page.mouse.move(x,y,{steps:12});await page.mouse.move(x,y);
    await page.waitForFunction(({index,expected})=>document.querySelectorAll('[data-testid="timeline-clips"] button')[index]?.getAttribute("data-drop-edge")===expected,{index:to,expected:edge},{timeout:10000});
    await row.screenshot({path:join(evidence,`timeline-drop-${edge}.png`)});
   }finally{await page.mouse.up();}
  };
  await moveAndCheck(()=>dragClip(2,0,"before"),offset,[c,a,b,d,e,...rest]);
  await moveAndCheck(()=>dragClip(0,4,"after"),4*clipFrames+offset,[a,b,d,e,c,...rest]);
  await stageButton.click();await assertStage(4*clipFrames+offset,offset*frameTick,originalFrame*frameTick);
  for(let i=0;i<2;i++){await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");}
  const dragRestored=await snap();assert.deepEqual(dragRestored.timeline,beforeReorder.timeline);assert.deepEqual(dragRestored.stage,beforeReorder.stage);

  // Editable persisted camera/object keyframes, exact same frame and Undo.
  await stageButton.click();await locate(112);
  await page.getByRole("spinbutton",{name:"3D 对象 X"}).fill("2");
  await page.getByRole("button",{name:"保存对象卡点"}).click();await status("保存 3D 卡点完成");
  assert.equal(await page.getByRole("spinbutton",{name:"3D 对象 X"}).inputValue(),"2");
  await page.getByRole("spinbutton",{name:"3D 机位 X"}).fill("4");
  await page.getByRole("button",{name:"保存机位卡点"}).click();await status("保存 3D 卡点完成");
  assert.equal(await page.getByRole("spinbutton",{name:"3D 机位 X"}).inputValue(),"4");
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");
  assert.equal(await page.getByRole("spinbutton",{name:"3D 机位 X"}).inputValue(),"5");
  // Trim first source by 5 frames: the cut moves, 3D still samples original source time.
  await assertVideo(112,112);
  await page.getByRole("spinbutton",{name:"源起点帧"}).fill("5");
  await page.getByRole("button",{name:"应用裁切"}).click();await status("应用裁切完成");
  await stageButton.click();await locate(220);await assertStage(220,0,225*frameTick);
  await assertVideo(220,225);
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");
  // Single edit split and Undo, 3D binding inherited by stable shot.
  await stageButton.click();await locate(112);await assertVideo(112,112);
  await page.getByText("专业切点操作",{exact:true}).click();
  await page.getByRole("button",{name:"在播放头拆分"}).click();await status("拆分镜头完成");
  assert.equal(await page.getByTestId("timeline-clips").getByRole("button").count(),9);
  await stageButton.click();await assertStage(112,112*frameTick,112*frameTick);
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");
  // Roll uses available left handle, preserves total duration and right source anchor.
  await assertVideo(112,112);
  await page.getByRole("spinbutton",{name:"源终点帧"}).fill("220");
  await page.getByRole("button",{name:"应用裁切"}).click();await status("应用裁切完成");
  const professional=page.getByText("专业切点操作",{exact:true});
  if(!await page.getByRole("button",{name:"应用滚动切点"}).isVisible())await professional.click();
  await page.getByRole("spinbutton",{name:"滚动切点帧数"}).fill("3");
  await page.getByRole("button",{name:"应用滚动切点"}).click();await status("滚动切点完成");
  await stageButton.click();await locate(223);await assertStage(223,3*frameTick,228*frameTick);
  await assertVideo(223,228);
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");
  // Native contiguous simple edits can be packaged, not claimed to open in an NLE.
  await choose([evidence]);
  await page.getByText("可编辑交付（OTIO）",{exact:true}).click();
  const beforeHandoff=new Set(await readdir(evidence));
  await page.getByRole("button",{name:"导出可编辑素材包"}).click();await status("可编辑素材包已导出");
  const handoffs=(await readdir(evidence)).filter(name=>name.startsWith("AIVORA-OTIO-")&&!beforeHandoff.has(name));
  assert.equal(handoffs.length,1);
  const handoff=join(evidence,handoffs[0]);
  assert.equal(await page.getByTestId("handoff-result").getAttribute("data-directory"),handoff);
  assert.ok((await readdir(handoff)).some(name=>name.endsWith(".otio")));
  await page.getByText("可编辑交付（OTIO）",{exact:true}).click();
  // Cross-cut independent audio. A separate dialogue over native mix is rejected;
  // changing role to ambience succeeds without erasing original video.
  await locate(210);await page.getByText("独立声音轨 / 声音所有权",{exact:true}).click();
  await choose([audio]);await page.getByRole("button",{name:"导入独立音频"}).click();await status("导入独立音频完成");
  await page.getByRole("combobox",{name:"独立音频素材"}).selectOption({label:"independent.wav"});
  await page.getByRole("combobox",{name:"音轨角色"}).selectOption("dialogue");
  await page.getByRole("button",{name:"添加到当前播放头"}).click();
  await page.locator(".status.error").waitFor();assert.equal(await page.getByTestId("audio-track").count(),0);
  await page.getByRole("combobox",{name:"音轨角色"}).selectOption("ambience");
  await page.getByRole("button",{name:"添加到当前播放头"}).click();await status("添加独立音频完成");
  assert.equal(await page.getByTestId("audio-track").count(),1);
  // Opt-in with no independent dialogue is a no-op, one transactional Undo.
  const ducking=page.getByRole("checkbox",{name:"对白优先"});
  assert.equal(await ducking.isChecked(),false);
  // Controlled checkbox reflects the committed IPC snapshot, not the immediate DOM click.
  const waitDucking=enabled=>page.waitForFunction(expected=>{const input=document.querySelector('input[aria-label="对白优先"]');return input?.checked===expected&&!input.disabled;},enabled);
  await ducking.click();await status("切换对白优先完成");await waitDucking(true);assert.equal(await ducking.isChecked(),true);
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");assert.equal(await ducking.isChecked(),false);
  await ducking.click();await status("切换对白优先完成");await waitDucking(true);assert.equal(await ducking.isChecked(),true);
  await page.getByRole("button",{name:"关闭工程"}).click();await page.getByRole("heading",{name:"从剧本到成片"}).waitFor();
  await page.getByRole("button",{name:"重新打开"}).click();await status("恢复工程完成");
  assert.equal(await page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:/剪辑/}).getAttribute("aria-current"),"step");
  await stage("剧本");await page.getByRole("textbox",{name:"剧本原文"}).waitFor();
  assert.equal(await page.getByRole("textbox",{name:"剧本原文"}).inputValue(),script);
  await stage("剪辑");assert.equal(await page.getByTestId("timeline-clips").getByRole("button").count(),8);assert.equal(await page.getByTestId("audio-track").count(),1);
  await page.getByText("独立声音轨 / 声音所有权",{exact:true}).click();assert.equal(await ducking.isChecked(),true);
  await stageButton.click();await locate(112);await assertStage(112,112*frameTick,112*frameTick);
  assert.equal(await page.getByRole("spinbutton",{name:"3D 对象 X"}).inputValue(),"2");
  await page.getByRole("button",{name:"导出 MP4"}).click();await status("MP4 已导出");
  const report=page.getByTestId("qc-report");await report.locator("summary").click();
  const qc=JSON.parse(await report.locator("pre").innerText());
  assert.equal(qc.expectedCompared,true);assert.equal(qc.creativeStatus,"unreviewed");
  const result=JSON.parse(run(ffprobe,["-v","error","-count_frames","-show_streams","-of","json",output]));
  assert.equal(Number(result.streams.find(s=>s.codec_type==="video").nb_read_frames),1800);assert.ok(result.streams.some(s=>s.codec_type==="audio"));
  // Quantify the decoded physical mix on either side of the cut, not only the
  // presence of an AAC stream. Native and 1030Hz test tone must both survive.
  const tone=(at,hz)=>{
    const pcm=run(ffmpeg,["-v","error","-ss",String(at),"-i",output,"-t","0.2","-vn","-ac","1","-ar","48000","-f","s16le","-"],undefined,true);
    let sin=0,cos=0;const count=pcm.length/2;for(let i=0;i<count;i++){const value=pcm.readInt16LE(i*2)/32768;sin+=value*Math.sin(2*Math.PI*hz*i/48000);cos+=value*Math.cos(2*Math.PI*hz*i/48000);}return 2*Math.hypot(sin,cos)/count;
  };
  for(const [at,hz] of [[7.1,300],[7.6,340]]) {assert.ok(tone(at,hz)>.015,"native tone preserved");assert.ok(tone(at,1030)>.008,"independent tone crosses cut");}
  await writeFile(join(evidence,"qc.json"),JSON.stringify(qc,null,2));
  await page.screenshot({path:join(evidence,"editor-final.png")});
  await page.getByRole("button",{name:"预览整集"}).click();await status("整集预览完成");
  const player=page.locator('video[aria-label="整集真实视频预览"]');
  await player.waitFor();
  await page.getByRole("button",{name:"播放",exact:true}).click();
  await page.waitForFunction(()=>{const v=document.querySelector('video[aria-label="整集真实视频预览"]');return v?.currentTime>.2&&Number(document.querySelector('[data-testid="current-frame"]')?.getAttribute("data-frame"))>0;});
  await page.getByRole("button",{name:"暂停",exact:true}).click();
  await page.getByRole("button",{name:"播放",exact:true}).waitFor();
  const last=Number(await page.getByTestId("current-frame").getAttribute("data-frame"));
  await stageButton.click();await assertStage(last,last%clipFrames*frameTick,last*frameTick);
  console.log(JSON.stringify({ok:true,frames:1800,evidenceFrames,output,qc:qc.technicalStatus,creative:qc.creativeStatus,lastPresentedFrame:last,rendererKind,plannedBlocking:{eventFrame,preMediaPlanSaved:true,confirmedUndoRedo:true,actualVideoUnchanged:true},reorderFocus:{originalFrame,offsetFrame:offset,adjacentTwice:true,directOneRevision:true,nativeDragBeforeAfter:true,visibleInsertionEdge:true,stageBasisUnchanged:true,undoRestored:true}}));
 }finally{await app.close();}
}finally{await rm(root,{recursive:true,force:true});}
