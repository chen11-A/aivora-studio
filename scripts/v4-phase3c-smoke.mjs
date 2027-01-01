import assert from "node:assert/strict";
import {Buffer} from "node:buffer";
import {mkdtemp,mkdir,readdir,rm,readFile,copyFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {_electron as electron} from "playwright-core";
const root=await mkdtemp(join(tmpdir(),"aivora-v4-p3c-"));
const evidence=resolve("artifacts/v4-smoke/phase3c");await mkdir(evidence,{recursive:true});
const profile=join(root,"profile"),ffmpeg=process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobe=process.env.AIVORA_V4_FFPROBE||"ffprobe";
const paths=[join(root,"retime-A.mp4"),join(root,"retime-B.mp4")],alpha=join(root,"alpha-reference.png"),stem=join(root,"ambience-tone.wav"),voiceZh=join(root,"local-dialogue-zh.wav"),voiceEn=join(root,"local-dialogue-en.wav"),output=join(evidence,`retime-hold-${Date.now()}.mp4`),sheet=join(evidence,`reference-sheet-${Date.now()}.png`);
const width=160,height=90,fps=30;
function run(bin,args,input,raw=false){const result=spawnSync(bin,args,{input,encoding:raw?null:"utf8",windowsHide:true,timeout:180000,maxBuffer:32*1024*1024});if(result.status!==0)throw Error(`${bin}: ${result.error??result.stderr??result.status}`);return result.stdout;}
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
function frames(count,offset){
 const data=Buffer.alloc(width*height*3*count);
 for(let f=0;f<count;f++)for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const bit=y>=15&&y<55&&x>=8&&x<140?Math.floor((x-8)/12):-1;
  const color=bit>=0?((offset+f+1)>>bit)&1?235:16:85;
  const i=((f*height+y)*width+x)*3;data[i]=color;data[i+1]=color;data[i+2]=color;
 }
 return data;
}
function marker(path,filter="scale=160:90:flags=neighbor"){
 const data=run(ffmpeg,["-v","error","-i",path,"-vf",filter,"-frames:v","1","-f","rawvideo","-pix_fmt","rgb24","-"],undefined,true);
 let code=0;for(let bit=0;bit<11;bit++)if(data[(35*width+14+bit*12)*3]>128)code|=1<<bit;return code;
}
function tc(frame){return [Math.floor(frame/(fps*3600)),Math.floor(frame/(fps*60))%60,Math.floor(frame/fps)%60,frame%fps].map(n=>String(n).padStart(2,"0")).join(":");}
try{
 for(const [i,path] of paths.entries()){
  const count=i?60:180;
  run(ffmpeg,["-v","error","-f","rawvideo","-pix_fmt","rgb24","-s",`${width}x${height}`,"-r","30","-i","-","-f","lavfi","-i",`sine=frequency=${360+i*100}:sample_rate=48000:duration=${count/30}`,"-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-c:a","aac","-shortest",path],frames(count,i?1000:0));
 }
 const rgba=Buffer.alloc(32*16*4);
 for(let y=0;y<16;y++)for(let x=0;x<32;x++){const i=(y*32+x)*4;rgba[i]=220;rgba[i+1]=140;rgba[i+2]=90;rgba[i+3]=x<10?0:x<20?128:255;}
 run(ffmpeg,["-v","error","-f","rawvideo","-pix_fmt","rgba","-s","32x16","-i","-","-frames:v","1","-threads","1",alpha],rgba);
 run(ffmpeg,["-v","error","-f","lavfi","-i","sine=frequency=1100:sample_rate=48000:duration=1","-c:a","pcm_s16le",stem]);
 for(const [path,hz] of [[voiceZh,710],[voiceEn,910]])run(ffmpeg,["-v","error","-f","lavfi","-i",`sine=frequency=${hz}:sample_rate=48000:duration=0.8`,"-c:a","pcm_s16le",path]);
 const app=await electron.launch({args:["--use-angle=swiftshader",resolve("out-v4/main/index.js")],env:{...process.env,AIVORA_V4_USER_DATA:profile,AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe},timeout:60000});
 try{
  const page=await app.firstWindow();page.setDefaultTimeout(60000);
  const choose=files=>app.evaluate(({dialog},files)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:files});},files);
  await app.evaluate(({dialog},files)=>{dialog.showSaveDialog=async(_win,options)=>({canceled:false,filePath:options?.defaultPath?.endsWith(".png")?files.sheet:files.output});},{sheet,output});
  const stage=name=>page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:new RegExp(name)}).click();
  const status=text=>page.getByRole("status").filter({hasText:text}).waitFor({timeout:180000});
  await page.getByRole("textbox",{name:"新工程剧名"}).fill("P3C 变速和实际交付");
  await page.getByRole("combobox",{name:"输出画幅"}).selectOption("360");await page.getByRole("button",{name:"创建空工程"}).click();
  await page.getByRole("textbox",{name:"剧本原文"}).fill("阿宁：你好。\n她走到窗边。");await page.getByRole("button",{name:"保存剧本",exact:true}).click();await status("保存剧本完成");
  await page.getByRole("button",{name:"确认故事节拍"}).click();await status("确认故事节拍完成");
  await stage("角色场景");await choose([alpha]);await page.getByRole("button",{name:"导入参考图片"}).click();await status("导入参考图片完成");
  const actor=page.locator(".entity-card").filter({has:page.getByText("阿宁",{exact:true})});
  await actor.getByRole("combobox",{name:"阿宁 参考素材"}).selectOption({label:"alpha-reference.png"});
  await actor.getByRole("button",{name:"添加参考候选"}).click();await status("添加参考候选完成");
  await actor.getByRole("button",{name:"采用参考",exact:true}).click();await status("采用参考完成");
  await page.getByText("已采用参考 · 真实像素检查",{exact:true}).click();
  await page.getByRole("checkbox",{name:"参考必须具有透明像素"}).check();
  await page.getByRole("button",{name:"检查当前已采用参考"}).click();await status("参考像素检查完成");
  const pixels=page.getByTestId("alpha-pixels");
  assert.equal(Number(await pixels.getAttribute("data-transparent")),160);
  assert.equal(Number(await pixels.getAttribute("data-semitransparent")),160);
  assert.equal(Number(await pixels.getAttribute("data-opaque")),192);
  assert.equal(Number(await pixels.getAttribute("data-total")),512);
  await page.getByRole("button",{name:"导出所选有效参考接触表"}).click();await status("真实参考接触表已导出");
  const sheetResult=page.getByTestId("reference-sheet-result");await sheetResult.waitFor();
  await page.waitForFunction(()=>{const image=document.querySelector('img[alt="真实参考图片接触表"]');return image?.complete&&image.naturalWidth>0;});
  assert.ok((await sheetResult.innerText()).includes(sha(await readFile(sheet))));
  await page.screenshot({path:join(evidence,"actual-alpha-qc.png")});
  await choose(paths);await page.getByRole("button",{name:"导入视频",exact:true}).click();await status("导入视频完成");
  await stage("分镜");await page.getByRole("button",{name:"生成本地导演计划"}).click();await status("生成本地导演计划完成");
  await page.getByRole("button",{name:"采用导演计划",exact:true}).click();await status("采用导演计划完成");
  await page.getByRole("combobox",{name:"对白 采用视频"}).selectOption({label:"retime-A.mp4"});await status("采用镜头完成");
  await page.getByRole("combobox",{name:"动作 采用视频"}).selectOption({label:"retime-B.mp4"});await status("采用镜头完成");
  await stage("剪辑");
  const timeline=page.getByTestId("timeline-clips").getByRole("button");
  const assertTimeline=async(first,second)=>{
   assert.equal(await timeline.count(),2);assert.equal(Number(await timeline.nth(0).getAttribute("data-output-frames")),first);assert.equal(Number(await timeline.nth(1).getAttribute("data-start-frame")),first);assert.equal(Number(await timeline.nth(1).getAttribute("data-output-frames")),second);
  };
  await assertTimeline(180,60);
  await page.getByText(/字幕 · 0 个当前语言时间段/).click();await page.getByRole("combobox",{name:"字幕原文对白"}).selectOption({label:"你好。"});
  await page.getByRole("spinbutton",{name:"字幕源起帧"}).fill("30");await page.getByRole("spinbutton",{name:"字幕源终帧"}).fill("90");
  await page.getByRole("button",{name:"保存源定位字幕"}).click();await status("保存源定位字幕完成");
  await page.getByRole("combobox",{name:"选择字幕条目"}).selectOption({label:"你好。"});
  await page.getByRole("textbox",{name:"字幕语言代码"}).fill("en-US");await page.getByRole("textbox",{name:"字幕人工译文"}).fill("Hello.");
  await page.getByRole("button",{name:"保存人工语言版本"}).click();await status("保存字幕语言版本完成");
  await page.getByRole("button",{name:"3D 代理",exact:true}).click();await page.getByRole("button",{name:"初始化场次 3D"}).click();await status("初始化场次 3D完成");
  const code=page.getByRole("textbox",{name:"主时间码（非丢帧）"});
  const locate=async frame=>{await code.fill(tc(frame));await code.press("Enter");await page.waitForFunction(f=>document.querySelector('[data-testid="current-frame"]')?.getAttribute("data-frame")===String(f),frame);};
  const stageButton=page.getByRole("button",{name:"3D 代理",exact:true}),videoButton=page.getByRole("button",{name:"实际视频",exact:true});
  const session=(await readdir(profile)).find(name=>name.startsWith("preview-session-"));assert.ok(session);const cache=join(profile,session);
  async function mapped(frame,sourceTick,performanceTick,expected,label){
   await stageButton.click();await locate(frame);
   const sample=page.getByTestId("stage-sample");await sample.waitFor();
   assert.equal(Number(await sample.getAttribute("data-source-tick")),sourceTick);assert.equal(Number(await sample.getAttribute("data-performance-tick")),performanceTick);
   const old=new Set(await readdir(cache));await videoButton.click();
   await page.waitForFunction(f=>{const image=document.querySelector('img[alt="实际解码预览帧"]');return image?.complete&&image.getAttribute("data-frame")===String(f);},frame);
   const files=(await readdir(cache)).filter(name=>name.endsWith(".png")&&!old.has(name));assert.equal(files.length,1);
   const path=join(cache,files[0]);assert.equal(marker(path),expected);await copyFile(path,join(evidence,`retime-${label}.png`));
  }
  async function retime(mode,{hold}={}){
   await stageButton.click();await locate(0);await videoButton.click();
   const control=page.getByRole("combobox",{name:"画面变速模式"});
   if(!await control.isVisible())await page.getByText("变速 / 定格",{exact:true}).click();
   await control.selectOption(mode);
   if(hold)await page.getByRole("spinbutton",{name:"定格呈现帧数"}).fill(String(hold));
   const apply=page.getByRole("button",{name:"应用变速/定格"});
   assert.equal(await apply.isEnabled(),false,"audible original must be explicitly muted/replaced");
   await page.getByRole("combobox",{name:"变速原声处理"}).selectOption("mute");
   await apply.click();await status("应用变速/定格完成");
  }
  const undo=async()=>{await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");};
  await retime("0.5");await assertTimeline(360,60);
  await mapped(17,68000,68000,9,"slow-middle");
  await mapped(359,1436000,1436000,180,"slow-tail");
  await mapped(360,0,1440000,1001,"slow-next-head");
  await page.getByText(/2\.000–6\.000s/).waitFor();
  await undo();await assertTimeline(180,60);
  await retime("2");await assertTimeline(90,60);
  await mapped(20,320000,320000,41,"fast-middle");
  await mapped(90,0,1440000,1001,"fast-next-head");
  await page.getByText(/0\.500–1\.500s/).waitFor();await undo();await assertTimeline(180,60);
  await retime("hold",{hold:45});await assertTimeline(45,60);
  await mapped(44,0,0,1,"hold-tail");await mapped(45,0,1440000,1001,"hold-next-head");
  // Holding source frame 0 removes the 30–90 dialogue interval. Neither a
  // missing source anchor nor deleting a required line may produce a master.
  const snapshot=async()=>(await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"}))).snapshot;
  const held=await snapshot(),heldLine=held.production.subtitleDocuments[0].document.lines[0];
  assert.deepEqual([heldLine.sourceInTick,heldLine.sourceOutTick],[30*8000,90*8000]);
  async function rejectExport(reason){
   const before=await snapshot();
   await page.getByRole("button",{name:"导出 MP4"}).click();
   await page.locator(".status.error").filter({hasText:reason}).waitFor();
   await assert.rejects(readFile(output),{code:"ENOENT"});
   assert.deepEqual(await snapshot(),before);
  }
  await rejectExport("交付字幕已失去源定位或被剪断，请逐句复核："+heldLine.id);
  const heldChoice=page.getByRole("combobox",{name:"选择字幕条目"});
  if(!await heldChoice.isVisible())await page.getByText(/字幕 · 0 个当前语言时间段/).click();
  await heldChoice.selectOption({label:"你好。"});
  page.once("dialog",d=>d.accept());await page.getByRole("button",{name:"移除此条字幕",exact:true}).click();await status("移除字幕完成");
  assert.equal((await snapshot()).production.subtitleDocuments[0].document.lines.length,0);
  await rejectExport("对白缺少对应字幕，请核对 对白 · "+heldLine.beatId);
  await undo();assert.deepEqual((await snapshot()).production.subtitleDocuments,held.production.subtitleDocuments);
  await page.getByRole("button",{name:"关闭工程"}).click();await page.getByRole("heading",{name:"从剧本到成片"}).waitFor();
  await page.getByRole("button",{name:"重新打开"}).click();await status("恢复工程完成");
  assert.equal(await page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:/剪辑/}).getAttribute("aria-current"),"step");
  await stage("剧本");await page.getByRole("textbox",{name:"剧本原文"}).waitFor();
  assert.equal(await page.getByRole("textbox",{name:"剧本原文"}).inputValue(),"阿宁：你好。\n她走到窗边。");
  await stage("剪辑");
  await assertTimeline(45,60);await mapped(44,0,0,1,"hold-reopen");
  await undo();await assertTimeline(180,60);
  await stageButton.click();await locate(0);await videoButton.click();
  const audioSummary=page.getByText("独立声音轨 / 声音所有权",{exact:true});await audioSummary.click();
  await choose([stem,voiceZh,voiceEn]);await page.getByRole("button",{name:"导入独立音频"}).click();await status("导入独立音频完成");
  await page.getByRole("combobox",{name:"独立音频素材"}).selectOption({label:"ambience-tone.wav"});
  await page.getByRole("combobox",{name:"音轨角色"}).selectOption("ambience");await page.getByRole("button",{name:"添加到当前播放头"}).click();await status("添加独立音频完成");
  await page.getByRole("combobox",{name:"视频声音所有权"}).selectOption("replace");await status("修改声音所有权完成");
  const subtitleChoice=page.getByRole("combobox",{name:"选择字幕条目"});
  if(!await subtitleChoice.isVisible())await page.getByText(/字幕 · 1 个当前语言时间段/).click();
  await subtitleChoice.selectOption({label:"你好。"});
  for(const [language,name] of [["zh-CN","local-dialogue-zh.wav"],["en-US","local-dialogue-en.wav"]]){
   await page.getByRole("textbox",{name:"字幕语言代码"}).fill(language);
   await page.getByRole("combobox",{name:"字幕配音素材"}).selectOption({label:name});
   await page.getByRole("button",{name:"绑定实际配音"}).click();await status("绑定实测配音完成");
  }
  // Test signals are real audio bytes, not a claim of actual spoken language.
  page.once("dialog",dialog=>dialog.accept());
  await page.getByRole("button",{name:"应用当前语种配音轨"}).click();await status("应用当前语种配音轨完成");
  assert.equal(await page.getByTestId("audio-track").count(),2);
  await page.getByText("多语言可移植交付（字幕与代表音轨分开）",{exact:true}).click();
  await page.getByRole("checkbox",{name:"选择交付语种 en-US"}).check();
  const previousDeliveries=new Set(await readdir(evidence));
  await choose([evidence]);await page.getByRole("button",{name:"导出所选语种交付包"}).click();await status("可移植多语言交付包已导出");
  const receipt=page.getByTestId("portable-delivery-result");await receipt.waitFor();await receipt.screenshot({path:join(evidence,"portable-delivery-ui.png")});
  const deliveries=(await readdir(evidence)).filter(name=>name.startsWith("AIVORA-delivery-")&&!previousDeliveries.has(name));
  assert.equal(deliveries.length,1);const [folder]=deliveries;
  const directory=join(evidence,folder),manifest=JSON.parse(await readFile(join(directory,"manifest.json"),"utf8"));
  assert.equal(manifest.variants.length,2);assert.equal(manifest.pictures.length,1);assert.equal(manifest.receivingClient,"not-tested");
  for(const variant of manifest.variants){
   assert.equal(variant.format.frames,240);assert.equal(variant.samples48k,384000);assert.equal(variant.cleanME,false);assert.equal(variant.independentTracks.length,2);assert.equal(variant.voiceEvidence.declaredLines,1);assert.equal(variant.voiceEvidence.verifiedPlacements,1);assert.equal(variant.voiceEvidence.spokenContentVerified,false);
   for(const file of [variant.mp4,variant.pcmMix,variant.srt,variant.ass,...variant.independentTracks.map(track=>track.wav)]){
    assert.equal(sha(await readFile(join(directory,file.path))),file.sha256);assert.equal(file.path.startsWith("variant-"),true);
   }
  }
  const zh=manifest.variants.find(item=>item.language==="zh-CN"),en=manifest.variants.find(item=>item.language==="en-US");assert.ok(zh&&en);
  assert.match(await readFile(join(directory,zh.srt.path),"utf8"),/你好。/);assert.match(await readFile(join(directory,en.srt.path),"utf8"),/Hello\./);
  assert.equal(sha(await readFile(join(directory,manifest.pictures[0].videoOnly.path))),manifest.pictures[0].videoOnly.sha256);
  const tone=(path,hz)=>{
   const pcm=run(ffmpeg,["-v","error","-ss","1.2","-i",path,"-t","0.2","-ac","1","-ar","48000","-f","f32le","-"],undefined,true);
   let sin=0,cos=0;const count=pcm.length/4;for(let i=0;i<count;i++){const v=pcm.readFloatLE(i*4);sin+=v*Math.sin(2*Math.PI*hz*i/48000);cos+=v*Math.cos(2*Math.PI*hz*i/48000);}return 2*Math.hypot(sin,cos)/count;
  };
  assert.ok(tone(join(directory,zh.pcmMix.path),710)>.03);
  assert.ok(tone(join(directory,en.pcmMix.path),910)>.03);
  assert.ok(tone(join(directory,zh.pcmMix.path),910)<.005);
  assert.ok(tone(join(directory,en.pcmMix.path),710)<.005);
  // Revise a spoken line, then delete the last line. Edits don't silently remove applied tracks
  // or re-attest old audio. Clearing must be explicit, reversible, and preserve unrelated stems.
  const beforeVoice=await snapshot(),oldDoc=beforeVoice.production.subtitleDocuments[0].document;
  const language=oldDoc.language,original=oldDoc.lines[0].variants.find(v=>v.language===language);
  assert.ok(original.voice);assert.equal(beforeVoice.timeline.tracks.filter(t=>t.id.startsWith("subtitle-voice:")).length,1);
  await page.getByRole("textbox",{name:"字幕语言代码"}).fill(language);
  await page.getByRole("textbox",{name:"字幕人工译文"}).fill("再见。");
  await page.getByRole("button",{name:"保存人工语言版本"}).click();await status("保存字幕语言版本完成");
  const revised=await snapshot(),variants=revised.production.subtitleDocuments[0].document.lines[0].variants;
  assert.equal(variants.find(v=>v.language===language).voice,undefined);assert.deepEqual(variants.filter(v=>v.language!==language),oldDoc.lines[0].variants.filter(v=>v.language!==language));
  assert.deepEqual(revised.assets,beforeVoice.assets);assert.deepEqual(revised.timeline,beforeVoice.timeline);
  page.once("dialog",d=>d.accept());await page.getByRole("button",{name:"移除此条字幕",exact:true}).click();await status("移除字幕完成");
  const removed=await snapshot();assert.equal(removed.production.subtitleDocuments[0].document.lines.length,0);
  const clear=page.getByRole("button",{name:"移除已应用的字幕配音轨"});
  page.once("dialog",d=>d.dismiss());await clear.click();assert.deepEqual(await snapshot(),removed);
  page.once("dialog",d=>d.accept());await clear.click();await status("移除已应用的字幕配音轨完成");
  const cleared=await snapshot();assert.deepEqual(cleared.timeline.tracks,beforeVoice.timeline.tracks.filter(t=>!t.id.startsWith("subtitle-voice:")));
  assert.deepEqual(cleared.assets,beforeVoice.assets);assert.equal(await clear.count(),0);
  await page.getByRole("button",{name:"关闭工程"}).click();await status("工程已关闭");await page.getByRole("button",{name:"重新打开"}).click();await status("恢复工程完成");
  assert.equal(await page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:/剪辑/}).getAttribute("aria-current"),"step");
  assert.deepEqual((await snapshot()).timeline,cleared.timeline);
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");assert.deepEqual((await snapshot()).timeline,beforeVoice.timeline);
  // Same real sources and retime controls, in a separate two-action project.
  // This positive control has no dialogue to be lost when muting a hold.
  await page.getByRole("button",{name:"关闭工程"}).click();await status("工程已关闭");
  await page.getByRole("textbox",{name:"新工程剧名"}).fill("P3C 无对白定格");
  await page.getByRole("combobox",{name:"输出画幅"}).selectOption("360");await page.getByRole("button",{name:"创建空工程"}).click();
  await page.getByRole("textbox",{name:"剧本原文"}).fill("她走到窗边。\n她推开窗。");
  await page.getByRole("button",{name:"保存剧本",exact:true}).click();await status("保存剧本完成");
  const beats=page.getByRole("checkbox",{name:"本拍独立成镜"});
  assert.equal(await beats.count(),2);await beats.nth(0).check();await beats.nth(1).check();
  await page.getByRole("button",{name:"确认故事节拍"}).click();await status("确认故事节拍完成");
  await stage("角色场景");await choose(paths);await page.getByRole("button",{name:"导入视频",exact:true}).click();await status("导入视频完成");
  await stage("分镜");await page.getByRole("button",{name:"生成本地导演计划"}).click();await status("生成本地导演计划完成");
  await page.getByRole("button",{name:"采用导演计划",exact:true}).click();await status("采用导演计划完成");
  const actions=page.getByRole("combobox",{name:"动作 采用视频",exact:true});
  assert.equal(await actions.count(),2);
  await actions.nth(0).selectOption({label:"retime-A.mp4"});await status("采用镜头完成");
  await actions.nth(1).selectOption({label:"retime-B.mp4"});await status("采用镜头完成");
  await stage("剪辑");await assertTimeline(180,60);
  await stageButton.click();await page.getByRole("button",{name:"初始化场次 3D"}).click();await status("初始化场次 3D完成");
  await retime("hold",{hold:45});await assertTimeline(45,60);
  await page.getByRole("button",{name:"导出 MP4"}).click();await status("MP4 已导出");
  const exported=JSON.parse(run(ffprobe,["-v","error","-count_frames","-show_streams","-of","json",output]));
  assert.equal(Number(exported.streams.find(item=>item.codec_type==="video").nb_read_frames),105);
  assert.equal(marker(output,"select=eq(n\\,44),scale=160:90:flags=neighbor"),1);
  assert.equal(marker(output,"select=eq(n\\,45),scale=160:90:flags=neighbor"),1001);
  await undo();await assertTimeline(180,60);
  console.log(JSON.stringify({ok:true,voiceRevisionRecovery:true,alphaPixels:[160,160,192],retimeFrames:[420,150,105],portableLanguages:manifest.variants.map(item=>item.language),portablePictures:manifest.pictures.length,remoteGeneration:false}));
 }finally{await app.close();}
}finally{await rm(root,{recursive:true,force:true});}
