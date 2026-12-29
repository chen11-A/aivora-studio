import assert from "node:assert/strict";
import {mkdtemp,mkdir,rm,readFile,writeFile,readdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {spawnSync} from "node:child_process";
import {_electron as electron} from "playwright-core";
const root=await mkdtemp(join(tmpdir(),"aivora-v4-shot-group-"));
const evidence=resolve("artifacts/v4-smoke/shot-group");await mkdir(evidence,{recursive:true});
const profile=join(root,"profile"),ffmpeg=process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobe=process.env.AIVORA_V4_FFPROBE||"ffprobe";
const long=join(root,"group.mp4"),prior=join(root,"prior.mp4");
function run(bin,args,raw=false){const r=spawnSync(bin,args,{encoding:raw?null:"utf8",windowsHide:true,timeout:120000,maxBuffer:16*1024*1024});if(r.status!==0)throw Error(`${bin}: ${r.error??r.stderr??r.status}`);return r.stdout;}
try{
 run(ffmpeg,["-v","error","-f","lavfi","-i","color=red:s=320x180:r=30:d=1","-f","lavfi","-i","color=blue:s=320x180:r=30:d=1","-filter_complex","[0:v][1:v]concat=n=2:v=1:a=0","-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-r","30","-video_track_timescale","240000",long]);
 run(ffmpeg,["-v","error","-f","lavfi","-i","color=lime:s=320x180:r=30:d=1","-c:v","libx264","-threads","2","-pix_fmt","yuv420p",prior]);
 const original=await readFile(long);
 const rgb=run(ffmpeg,["-v","error","-i",long,"-vf","select=between(n\\,29\\,30),scale=1:1","-fps_mode","passthrough","-pix_fmt","rgb24","-f","rawvideo","-threads","1","-"],true);assert.equal(rgb.length,6);assert.ok(rgb[0]>200&&rgb[2]<30&&rgb[3]<30&&rgb[5]>200,"actual source has cut at 1 second");
 const app=await electron.launch({args:["--use-angle=swiftshader",resolve("out-v4/main/index.js")],env:{...process.env,AIVORA_V4_USER_DATA:profile,AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe},timeout:60000});
 try{
  const page=await app.firstWindow();page.setDefaultTimeout(60000);
  const stage=name=>page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:new RegExp(name)}).click();
  const status=text=>page.getByRole("status").filter({hasText:text}).waitFor({timeout:180000});
  const snapshot=async()=>{const r=await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}));assert.equal(r.kind,"project");return r.snapshot;};
  await page.getByRole("textbox",{name:"新工程剧名"}).fill("人工镜头组候选");await page.getByRole("combobox",{name:"输出画幅"}).selectOption("360");await page.getByRole("button",{name:"创建空工程"}).click();
  await page.getByRole("textbox",{name:"剧本原文"}).fill("阿宁：你好。\n她走到窗边。");await page.getByRole("button",{name:"保存剧本",exact:true}).click();await status("保存剧本完成");await page.getByRole("button",{name:"确认故事节拍"}).click();await status("确认故事节拍完成");
  await stage("角色场景");await app.evaluate(({dialog},files)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:files});},[long,prior]);await page.getByRole("button",{name:"导入视频",exact:true}).click();await status("导入视频完成");
  await stage("分镜");await page.getByRole("button",{name:"生成本地导演计划"}).click();await status("生成本地导演计划完成");await page.getByRole("button",{name:"采用导演计划",exact:true}).click();await status("采用导演计划完成");
  await page.getByRole("combobox",{name:"对白 采用视频"}).selectOption({label:"prior.mp4"});await status("采用镜头完成");
  const cards=page.locator(".shot-groups .shot-card");await cards.nth(0).getByText(/^视频候选 /).click();await cards.nth(0).getByRole("button",{name:"锁定镜头",exact:true}).click();await status("锁定镜头完成");
  const before=await snapshot();assert.equal(before.production.takes.length,1);assert.equal(before.production.takeSelections[0].locked,true);
  await page.getByText("长视频按镜头分段登记（候选）",{exact:true}).click();await page.getByRole("combobox",{name:"镜头组原片"}).selectOption({label:"group.mp4 · 2.000s"});
  await page.getByRole("checkbox",{name:"登记组镜头 1"}).check();await page.getByRole("checkbox",{name:"登记组镜头 2"}).check();
  const fill=async(name,value)=>page.getByRole("spinbutton",{name,exact:true}).fill(String(value));
  await fill("镜头组 1 源起帧",0);await fill("镜头组 1 源终帧",30);await fill("镜头组 2 源起帧",29);await fill("镜头组 2 源终帧",60);
  const confirm=page.getByRole("checkbox",{name:"人工确认镜头组切点"}),submit=page.getByRole("button",{name:"登记 2 个候选片段"});assert.equal(await submit.isDisabled(),true,"overlap denied");assert.equal(await confirm.isDisabled(),true);
  await fill("镜头组 2 源起帧",30);assert.equal(await submit.isDisabled(),true,"explicit manual review required");await confirm.check();await page.locator(".batch-panel").filter({hasText:"长视频按镜头分段登记（候选）"}).screenshot({path:join(evidence,"manual-review.png")});await submit.click();await status("登记镜头组候选完成");
  const registered=await snapshot();assert.equal(registered.revision,before.revision+1);assert.deepEqual(registered.production.takeSelections,before.production.takeSelections);assert.deepEqual(registered.timeline,before.timeline);
  const group=registered.production.takes.filter(take=>take.group);assert.equal(group.length,2);assert.equal(group[0].group.id,group[1].group.id);assert.deepEqual(group.map(take=>[take.sourceInTick,take.sourceOutTick]),[[0,240000],[240000,480000]]);assert.equal(group[0].group.boundarySource,"manual");
  await page.getByRole("button",{name:"关闭工程"}).click();await status("工程已关闭");await page.getByRole("button",{name:"重新打开"}).click();await status("恢复工程完成");assert.deepEqual((await snapshot()).production.takes,registered.production.takes);
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");const undone=await snapshot();assert.deepEqual(undone.production.takes,before.production.takes);assert.deepEqual(undone.production.takeSelections,before.production.takeSelections);assert.deepEqual(undone.timeline,before.timeline);
  await page.getByRole("button",{name:"重做",exact:true}).click();await status("重做完成");await stage("分镜");
  const second=cards.nth(1);await second.getByText(/^视频候选 /).click();const row=second.locator(".candidate-row").filter({hasText:/人工组 .*1\.000–2\.000s/});await row.getByRole("button",{name:"采用候选视频"}).click();await status("采用候选视频完成");
  const adopted=await snapshot();assert.deepEqual(adopted.production.takeSelections.find(item=>item.shotId===group[0].shotId),before.production.takeSelections[0]);assert.equal(adopted.production.takeSelections.find(item=>item.shotId===group[1].shotId).takeId,group[1].id);
  // Actual second candidate uses original BLUE source section, not entire 2s source.
  await stage("剪辑");const clips=page.getByTestId("timeline-clips").locator("button");assert.equal(await clips.nth(1).getAttribute("data-output-frames"),"30");
  // Settle the initial frame first, then decode only the newly requested preview file.
  await page.getByRole("button",{name:"实际视频",exact:true}).click();
  await page.waitForFunction(()=>{const im=document.querySelector('img[alt="实际解码预览帧"]');return im?.complete&&im.naturalWidth===640;});
  const session=(await readdir(profile)).find(name=>name.startsWith("preview-session-"));assert.ok(session);const cache=join(profile,session);const beforeNames=new Set(await readdir(cache));
  const code=page.getByRole("textbox",{name:"主时间码（非丢帧）"});await code.fill("00:00:01:00");await code.press("Enter");await page.waitForFunction(()=>{const im=document.querySelector('img[alt="实际解码预览帧"]');return im?.complete&&im.naturalWidth===640&&im.getAttribute("data-frame")==="30";});
  const images=(await readdir(cache)).filter(name=>name.endsWith(".png")&&!beforeNames.has(name));assert.equal(images.length,1,"one newly decoded settled preview");const image=images[0];const pixel=run(ffmpeg,["-v","error","-i",join(cache,image),"-vf","scale=1:1","-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"],true);assert.ok(pixel[2]>200&&pixel[0]<30,"adopted candidate decoded blue original segment");
  await page.screenshot({path:join(evidence,"adopted-blue-segment.png")});assert.deepEqual(await readFile(long),original,"original bytes unchanged");
  await writeFile(join(evidence,"evidence.json"),JSON.stringify({registrationOneRevision:true,originalPreserved:true,priorLockedUnchanged:true,group:group.map(take=>({sourceInTick:take.sourceInTick,sourceOutTick:take.sourceOutTick})),decodedBlue:true,reopen:true,undo:true},null,2));
  console.log(JSON.stringify({ok:true,groupCount:group.length,reopen:true,undo:true,actualDecodedBlue:true}));
 }finally{await app.close();}
}finally{await rm(root,{recursive:true,force:true});}
