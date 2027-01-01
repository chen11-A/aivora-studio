import assert from "node:assert/strict";
import {mkdtemp,mkdir,readdir,rm,copyFile,readFile,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve,isAbsolute} from "node:path";
import {spawnSync} from "node:child_process";
import {_electron as electron} from "playwright-core";
const root=await mkdtemp(join(tmpdir(),"aivora-v4-p3d-"));
const evidence=resolve("artifacts/v4-smoke/phase3d");await mkdir(evidence,{recursive:true});
const profile=join(root,"profile"),ffmpeg=process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobe=process.env.AIVORA_V4_FFPROBE||"ffprobe";
const a=join(root,"red-A.mp4"),b=join(root,"blue-B.mp4"),still=join(root,"green-overlay.png"),video=join(root,"yellow-overlay.mp4"),output=join(evidence,`composite-${Date.now()}.mp4`);
const width=640,height=360;
let checkpoint="setup";
function trace(step){checkpoint=step;console.log("[P3D] "+step);}
const watchdog=setTimeout(()=>{console.error("[P3D] smoke timed out after 15 minutes at: "+checkpoint);process.exit(1);},15*60*1000);
watchdog.unref();
function binaryPath(value){if(isAbsolute(value))return value;const result=spawnSync(process.platform==="win32"?"where.exe":"which",[value],{encoding:"utf8",windowsHide:true});if(result.status!==0)throw Error("Cannot resolve selected media executable "+value);return result.stdout.trim().split(/\r?\n/)[0];}
function run(bin,args,raw=false){const r=spawnSync(bin,args,{encoding:raw?null:"utf8",windowsHide:true,timeout:180000,maxBuffer:16*1024*1024});if(r.status!==0)throw Error(`${bin}: ${r.error??r.stderr??r.status}`);return r.stdout;}
function tc(frame){return [Math.floor(frame/108000),Math.floor(frame/1800)%60,Math.floor(frame/30)%60,frame%30].map(n=>String(n).padStart(2,"0")).join(":");}
function pixels(path,index){
 const args=["-v","error","-i",path,...(index===undefined?[]:["-vf",`select=eq(n\\,${index})`]),"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"];
 const data=run(ffmpeg,args,true);assert.equal(data.length,width*height*3);
 return (x,y)=>[data[(y*width+x)*3],data[(y*width+x)*3+1],data[(y*width+x)*3+2]];
}
function red([r,g,b]){assert.ok(r>180&&g<65&&b<65,`expected red, got ${r},${g},${b}`);}
function blue([r,g,b]){assert.ok(b>180&&g<65&&r<65,`expected blue, got ${r},${g},${b}`);}
function green([r,g,b]){assert.ok(g>150&&r<65&&b<65,`expected green, got ${r},${g},${b}`);}
function purple([r,g,b]){assert.ok(r>75&&b>75&&Math.abs(r-b)<55&&g<65,`expected mid dissolve, got ${r},${g},${b}`);}
function yellow([r,g,b]){assert.ok(r>150&&g>150&&b<65,`expected yellow, got ${r},${g},${b}`);}
function redGreen([r,g,b]){assert.ok(r>65&&g>65&&b<65,`expected mixed red/green, got ${r},${g},${b}`);}
function tone(path,time,hz){const pcm=run(ffmpeg,["-v","error","-ss",String(time),"-i",path,"-t","0.2","-vn","-ac","1","-ar","48000","-f","s16le","-"],true);let s=0,c=0;const n=pcm.length/2;for(let i=0;i<n;i++){const v=pcm.readInt16LE(i*2)/32768;s+=v*Math.sin(2*Math.PI*hz*i/48000);c+=v*Math.cos(2*Math.PI*hz*i/48000);}return 2*Math.hypot(s,c)/n;}
async function launch(){const app=await electron.launch({args:["--use-angle=swiftshader",resolve("out-v4/main/index.js")],env:{...process.env,AIVORA_V4_USER_DATA:profile,AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe},timeout:60000});
 app.process().stderr?.on("data",chunk=>{const message=String(chunk);if(message.includes("[AIVORA]")||message.includes("UnhandledPromiseRejection"))process.stderr.write(message);});return app;}
try{
 for(const [path,color,hz,duration] of [[a,"red",330,3],[b,"blue",550,3],[video,"yellow",1230,1]])run(ffmpeg,["-v","error","-f","lavfi","-i",`color=c=${color}:s=320x180:r=30:d=${duration}`,"-f","lavfi","-i",`sine=frequency=${hz}:sample_rate=48000:duration=${duration}`,"-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-c:a","aac","-shortest",path]);
 run(ffmpeg,["-v","error","-f","lavfi","-i","color=lime:s=64x64","-frames:v","1","-threads","1",still]);
 let app=await launch();
 try{
  let page=await app.firstWindow();page.setDefaultTimeout(60000);
  const choose=files=>app.evaluate(({dialog},files)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:files});},files);
  await app.evaluate(({dialog},path)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:path});},output);
  const stage=name=>page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:new RegExp(name)}).click();
  const status=text=>page.getByRole("status").filter({hasText:text}).waitFor({timeout:180000});
  await page.getByRole("button",{name:"模型设置"}).click();
  const settings=page.getByRole("dialog",{name:"模型与账户设置"});await settings.getByText("本地媒体工具（外部 FFmpeg）",{exact:true}).click();
  await settings.getByRole("button",{name:"检查本地媒体工具"}).click();await settings.getByTestId("media-doctor").getByText(/本地媒体工具实测可用/).waitFor();
  const ffmpegPath=binaryPath(ffmpeg),ffprobePath=binaryPath(ffprobe);
  await app.evaluate(({dialog},paths)=>{dialog.showOpenDialog=async(_win,options)=>({canceled:false,filePaths:[options.title.includes("FFprobe")?paths.ffprobePath:paths.ffmpegPath]});},{ffmpegPath,ffprobePath});
  await settings.getByRole("button",{name:"选择 FFmpeg / FFprobe"}).click();
  await settings.getByTestId("media-doctor").getByText(new RegExp("本地媒体工具实测可用")).waitFor();
  await settings.getByRole("button",{name:"选择 FFmpeg / FFprobe"}).waitFor({state:"visible"});
  await page.waitForFunction(()=>!document.querySelector('[aria-label="模型与账户设置"]')?.querySelector("button:disabled")||Array.from(document.querySelectorAll("button")).find(b=>b.textContent==="选择 FFmpeg / FFprobe")?.disabled===false);
  const savedTools=JSON.parse(await readFile(join(profile,"media-tools.v1.json"),"utf8"));assert.equal(savedTools.ffmpegPath,ffmpegPath);assert.equal(savedTools.ffprobePath,ffprobePath);
  await settings.getByRole("button",{name:"关闭设置"}).click();
  await page.getByRole("textbox",{name:"新工程剧名"}).fill("P3D 真实叠化画中画");await page.getByRole("combobox",{name:"输出画幅"}).selectOption("360");await page.getByRole("button",{name:"创建空工程"}).click();
  await page.getByRole("textbox",{name:"剧本原文"}).fill("阿宁：你好。\n她走到窗边。");await page.getByRole("button",{name:"保存剧本",exact:true}).click();await status("保存剧本完成");
  await page.getByRole("button",{name:"确认故事节拍"}).click();await status("确认故事节拍完成");
  await stage("角色场景");await choose([a,b,video]);await page.getByRole("button",{name:"导入视频",exact:true}).click();await status("导入视频完成");
  await choose([still]);await page.getByRole("button",{name:"导入参考图片"}).click();await status("导入参考图片完成");
  await stage("分镜");await page.getByRole("button",{name:"生成本地导演计划"}).click();await status("生成本地导演计划完成");
  await page.getByRole("button",{name:"采用导演计划",exact:true}).click();await status("采用导演计划完成");
  await page.getByRole("combobox",{name:"对白 采用视频"}).selectOption({label:"red-A.mp4"});await status("采用镜头完成");
  await page.getByRole("combobox",{name:"动作 采用视频"}).selectOption({label:"blue-B.mp4"});await status("采用镜头完成");
  await stage("剪辑");
  const stageButton=()=>page.getByRole("button",{name:"3D 代理",exact:true}),videoButton=()=>page.getByRole("button",{name:"实际视频",exact:true});
  await stageButton().click();await page.getByRole("button",{name:"初始化场次 3D"}).click();await status("初始化场次 3D完成");
  const locate=async frame=>{const code=page.getByRole("textbox",{name:"主时间码（非丢帧）"});await code.fill(tc(frame));await code.press("Enter");await page.waitForFunction(f=>document.querySelector('[data-testid="current-frame"]')?.getAttribute("data-frame")===String(f),frame);};
  await locate(90);await videoButton().click();
  await page.getByRole("spinbutton",{name:"源起点帧"}).fill("10");await page.getByRole("button",{name:"应用裁切"}).click();await status("应用裁切完成");
  const timeline=()=>page.getByTestId("timeline-clips").getByRole("button");
  assert.equal(Number(await timeline().nth(1).getAttribute("data-output-frames")),80);
  await page.getByText("入镜叠化（前一镜 → 当前镜）",{exact:true}).click();
  await page.getByRole("spinbutton",{name:"叠化呈现帧数"}).fill("5");await page.getByRole("button",{name:"应用入镜叠化"}).click();await status("应用入镜叠化完成");
  assert.equal(Number(await timeline().nth(1).getAttribute("data-start-frame")),90);
  let session=(await readdir(profile)).find(name=>name.startsWith("preview-session-"));assert.ok(session);
  let cache=join(profile,session);
  async function preview(frame,label){
   await stageButton().click();await locate(frame);
   const old=new Set(await readdir(cache));await videoButton().click();
   await page.waitForFunction(f=>{const im=document.querySelector('img[alt="实际解码预览帧"]');return im?.complete&&im.naturalWidth===640&&im.getAttribute("data-frame")===String(f);},frame);
   const files=(await readdir(cache)).filter(name=>name.endsWith(".png")&&!old.has(name));assert.equal(files.length,1);const path=join(cache,files[0]);await copyFile(path,join(evidence,`preview-${label}.png`));return pixels(path);
  }
  red((await preview(85,"dissolve-first"))(50,40));purple((await preview(87,"dissolve-middle"))(50,40));blue((await preview(89,"dissolve-last"))(50,40));blue((await preview(90,"hard-cut"))(50,40));
  await stageButton().click();await locate(87);const dual=page.getByTestId("stage-dissolve");await dual.waitFor();
  const samples=dual.locator("[data-weight-num]");assert.equal(await samples.count(),2);assert.equal(await samples.nth(0).getAttribute("data-weight-num"),"2");assert.equal(await samples.nth(1).getAttribute("data-source-tick"),String(7*8000));await dual.screenshot({path:join(evidence,"dual-stage.png")});
  // Author actual V2 still with a position/opacity keyframe.
  await locate(0);await videoButton().click();await page.getByText("V2 画中画 / 叠加层（实际合成）",{exact:true}).click();
  await page.getByRole("combobox",{name:"叠加素材",exact:true}).selectOption({label:"green-overlay.png"});
  const fill=async(name,value)=>page.getByRole("spinbutton",{name,exact:true}).fill(String(value));
  await fill("叠加起始主帧",0);await fill("叠加结束主帧",30);await fill("叠加归一化宽度",0.25);await fill("叠加归一化高度",0.5);
  await fill("叠加关键帧 1 X",0.5);await fill("叠加关键帧 1 Y",0.25);await fill("叠加关键帧 1 不透明度",1);
  await page.getByRole("button",{name:"添加 V2 叠加片段"}).click();await status("添加 V2 叠加完成");
  await stageButton().click();await locate(10);
  await page.getByRole("button",{name:"在主播放头增加叠加卡点"}).click();await fill("叠加关键帧 2 X",0.6);await fill("叠加关键帧 2 Y",0.25);await fill("叠加关键帧 2 不透明度",0.5);
  await page.getByRole("button",{name:"保存 V2 叠加修改"}).click();await status("保存叠加片段完成");
  green((await preview(0,"still-full"))(400,180));redGreen((await preview(10,"still-half"))(465,180));
  const sampled=page.getByTestId("overlay-sample");assert.equal(await sampled.getAttribute("data-x"),"384");assert.equal(await sampled.getAttribute("data-opacity-byte"),"128");
  // Overlay video has its own AAC test signal; that signal must never enter V1 mix.
  await stageButton().click();await locate(100);
  await page.getByRole("button",{name:"新建 V2 片段"}).click();await page.getByRole("combobox",{name:"叠加素材",exact:true}).selectOption({label:"yellow-overlay.mp4"});
  await fill("叠加起始主帧",100);await fill("叠加结束主帧",130);await fill("叠加视频源起帧",0);await fill("叠加归一化宽度",0.25);await fill("叠加归一化高度",0.5);await fill("叠加关键帧 1 X",0.5);await fill("叠加关键帧 1 Y",0.25);
  await page.getByRole("button",{name:"添加 V2 叠加片段"}).click();await status("添加 V2 叠加完成");
  assert.equal(await page.getByTestId("overlay-track").getByRole("button").count(),2);yellow((await preview(110,"video-pip"))(400,180));
  trace("video overlay physical pixels validated");
  // Any changed master cut invalidates the old V2 basis. Rebind is explicit and undoable.
  trace("stale overlay: locate and trim");await stageButton().click();await locate(0);await videoButton().click();await fill("源终点帧",89);await page.getByRole("button",{name:"应用裁切"}).click();await status("应用裁切完成");trace("stale overlay: trim committed");
  await page.getByTestId("overlay-stale").waitFor();assert.equal(await page.getByRole("button",{name:"导出 MP4"}).isEnabled(),false);
  trace("stale overlay: rebind");await page.getByRole("button",{name:"重新绑定当前主时间线"}).click();await status("重新绑定 V2完成");assert.equal(await page.getByRole("button",{name:"导出 MP4"}).isEnabled(),true);
  trace("stale overlay: undo rebind");await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");await page.getByTestId("overlay-stale").waitFor();
  await page.getByRole("button",{name:"撤销",exact:true}).click();await status("撤销完成");
  assert.equal(Number(await timeline().nth(1).getAttribute("data-start-frame")),90);assert.equal(await page.getByRole("button",{name:"导出 MP4"}).isEnabled(),true);
  trace("stale overlay: undo trim and assertions passed");
  // Actual packaged-style restart from same isolated appData; no auto-open.
  const projectPath=await page.locator(".project-info small").getAttribute("title");const last=JSON.parse(await readFile(join(profile,"last-v4-project.json"),"utf8"));assert.equal(last.directory,projectPath);
  trace("close first app");await app.close();trace("first app closed, relaunch");app=await launch();page=await app.firstWindow();page.setDefaultTimeout(60000);
  await page.getByRole("heading",{name:"从剧本到成片"}).waitFor();await page.getByRole("button",{name:"重新打开"}).click();await status("恢复工程完成");
  assert.equal(await page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:/剪辑/}).getAttribute("aria-current"),"step");
  await stage("剧本");await page.getByRole("textbox",{name:"剧本原文"}).waitFor();
  assert.equal(await page.getByRole("textbox",{name:"剧本原文"}).inputValue(),"阿宁：你好。\n她走到窗边。");
  await stage("剪辑");
  assert.equal(await page.locator(".project-info small").getAttribute("title"),projectPath);assert.equal(await page.getByTestId("overlay-track").getByRole("button").count(),2);
  session=(await readdir(profile)).find(name=>name.startsWith("preview-session-"));assert.ok(session);cache=join(profile,session);
  trace("reopened project, verify physical pixels");purple((await preview(87,"reopened-dissolve"))(50,40));yellow((await preview(110,"reopened-overlay"))(400,180));
  await app.evaluate(({dialog},path)=>{dialog.showSaveDialog=async()=>({canceled:false,filePath:path});},output);
  await page.getByRole("button",{name:"导出 MP4"}).click();await status("MP4 已导出");
  const probe=JSON.parse(run(ffprobe,["-v","error","-count_frames","-show_streams","-of","json",output]));
  assert.equal(Number(probe.streams.find(stream=>stream.codec_type==="video").nb_read_frames),170);
  red(pixels(output,85)(50,40));purple(pixels(output,87)(50,40));blue(pixels(output,90)(50,40));green(pixels(output,0)(400,180));redGreen(pixels(output,10)(465,180));yellow(pixels(output,110)(400,180));
  assert.ok(tone(output,2.75,330)>.03);assert.ok(tone(output,2.75,550)<.01);assert.ok(tone(output,3.2,550)>.03);assert.ok(tone(output,3.6,1230)<.005);
  trace("composite export pixels and audio validated");
  // Baked multilingual delivery through the actual desktop command. The existing
  // MP4 was exported before captions, so its real decoded picture is the oracle.
  await stageButton().click();await locate(0);await videoButton().click();
  await page.getByText(/字幕 · 0 个当前语言时间段/).click();
  await page.getByRole("combobox",{name:"字幕原文对白"}).selectOption({label:"你好。"});
  await fill("字幕源起帧",5);await fill("字幕源终帧",35);
  await page.getByRole("button",{name:"保存源定位字幕"}).click();await status("保存源定位字幕完成");
  await page.getByRole("combobox",{name:"选择字幕条目"}).selectOption({label:"你好。"});
  await page.getByRole("textbox",{name:"字幕语言代码"}).fill("en-US");await page.getByRole("textbox",{name:"字幕人工译文"}).fill("Hello.");
  await page.getByRole("button",{name:"保存人工语言版本"}).click();await status("保存字幕语言版本完成");
  await page.getByText("多语言可移植交付（字幕与代表音轨分开）",{exact:true}).click();
  await page.getByRole("checkbox",{name:"选择交付语种 en-US"}).check();
  assert.equal(await page.getByRole("button",{name:"导出所选语种交付包"}).isEnabled(),true);
  const oldDeliveries=new Set(await readdir(evidence));await choose([evidence]);
  await page.getByRole("button",{name:"导出所选语种交付包"}).click();await status("可移植多语言交付包已导出");
  const deliveryResult=page.getByTestId("portable-delivery-result");await deliveryResult.waitFor();await deliveryResult.screenshot({path:join(evidence,"composed-portable-ui.png")});
  const deliveries=(await readdir(evidence)).filter(name=>name.startsWith("AIVORA-delivery-")&&!oldDeliveries.has(name));
  assert.equal(deliveries.length,1);const [folder]=deliveries;
  const bundle=join(evidence,folder),manifest=JSON.parse(await readFile(join(bundle,"manifest.json"),"utf8"));
  assert.equal(manifest.schema,"aivora-multilingual-delivery-v2");assert.equal(manifest.pictures.length,1);assert.equal(manifest.variants.length,2);
  const master=manifest.pictures[0];assert.equal(master.format.frames,170);assert.equal(master.basis.transitions.length,1);assert.equal(master.basis.overlays.length,2);
  const decodedHash=path=>run(ffmpeg,["-v","error","-i",path,"-map","0:v:0","-an","-pix_fmt","yuv420p","-c:v","rawvideo","-threads","1","-fps_mode","passthrough","-f","hash","-hash","sha256","-"]).trim().split("=")[1];
  assert.equal(decodedHash(output),master.decodedPictureSha256);assert.equal(decodedHash(join(bundle,master.videoOnly.path)),master.decodedPictureSha256);
  for(const variant of manifest.variants){const film=join(bundle,variant.mp4.path);assert.equal(decodedHash(film),master.decodedPictureSha256);purple(pixels(film,87)(50,40));yellow(pixels(film,110)(400,180));assert.ok(tone(film,3.6,1230)<.005);}
  assert.match(await readFile(join(bundle,manifest.variants.find(item=>item.language==="zh-CN").srt.path),"utf8"),/你好。/);
  assert.match(await readFile(join(bundle,manifest.variants.find(item=>item.language==="en-US").ass.path),"utf8"),/Hello\./);

  trace("multilingual bundle decoded equality verified");
  for(const [w,h] of [[1280,800],[1920,1080]]){
   await app.evaluate(({BrowserWindow},size)=>{const window=BrowserWindow.getAllWindows()[0];if(window.isMaximized())window.unmaximize();window.setContentSize(size[0],size[1]);},[w,h]);
   try{await page.waitForFunction(size=>window.innerWidth===size[0]&&window.innerHeight===size[1],[w,h],{timeout:2000});}catch{await page.setViewportSize({width:w,height:h});await page.waitForFunction(size=>window.innerWidth===size[0]&&window.innerHeight===size[1],[w,h]);}
   const fits=await page.evaluate(()=>{const nav=document.querySelector(".stages"),head=document.querySelector(".editor .stage-head");return !!nav&&!!head&&nav.getBoundingClientRect().right<=window.innerWidth&&head.getBoundingClientRect().right<=window.innerWidth&&document.documentElement.scrollWidth<=window.innerWidth;});
   assert.ok(fits,`core controls fit ${w}x${h}`);await page.screenshot({path:join(evidence,`layout-${w}x${h}.png`)});
  }
  // A changed stored ID must not implicitly open a different project.
  trace("second app close, test wrong project identity");await app.close();
  await writeFile(join(profile,"last-v4-project.json"),JSON.stringify({...last,projectId:"fixture-wrong-project-id"}));
  app=await launch();page=await app.firstWindow();page.setDefaultTimeout(60000);
  await page.getByRole("heading",{name:"从剧本到成片"}).waitFor();
  await page.getByRole("button",{name:"重新打开"}).click();
  // The repository checks the stored ID before performing any additive schema writes.
  await page.locator(".status.error").filter({hasText:/工程 ID 不匹配。$/u}).waitFor();
  await page.getByRole("heading",{name:"从剧本到成片"}).waitFor();
  assert.equal(await page.locator(".project-info strong").innerText(),"尚未打开工程");
  assert.equal(await page.getByRole("button",{name:"关闭工程"}).isEnabled(),false);
  assert.deepEqual(await page.evaluate(()=>window.aivoraV4.request({kind:"snapshot"})),{kind:"closed"});
  console.log(JSON.stringify({ok:true,frames:170,actualDissolve:[85,87,89,90],actualOverlay:[0,10,110],audioHardCut:true,overlayAudioExcluded:true,fullRelaunch:true,wrongIdentityRejected:true,portableBakedPicture:master.decodedPictureSha256,portableLanguages:manifest.variants.map(item=>item.language),output}));
 }catch(error){console.error("[P3D] failed at "+checkpoint,error);throw error;}
 finally{trace("final app close");await app.close();trace("final app closed");}
}finally{try{await rm(root,{recursive:true,force:true});}finally{clearTimeout(watchdog);}}
