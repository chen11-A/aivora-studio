import assert from "node:assert/strict";
import {mkdtemp,mkdir,readdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {spawnSync} from "node:child_process";
import {_electron as electron} from "playwright-core";

const root=await mkdtemp(join(tmpdir(),"aivora-v4-playback-"));
const evidence=resolve("artifacts/v4-smoke/playback");await mkdir(evidence,{recursive:true});
const profile=join(root,"profile"),ffmpeg=process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobe=process.env.AIVORA_V4_FFPROBE||"ffprobe";
function run(bin,args,raw=false){const r=spawnSync(bin,args,{encoding:raw?null:"utf8",windowsHide:true,timeout:120000,maxBuffer:16*1024*1024});if(r.status!==0)throw Error(`${bin}: ${r.error??r.stderr??r.status}`);return r.stdout;}
function tone(path,time,hz){const pcm=run(ffmpeg,["-v","error","-ss",String(time),"-i",path,"-t","0.3","-vn","-ac","1","-ar","48000","-f","s16le","-"],true);let s=0,c=0;const n=pcm.length/2;for(let i=0;i<n;i++){const v=pcm.readInt16LE(i*2)/32768;s+=v*Math.sin(2*Math.PI*hz*i/48000);c+=v*Math.cos(2*Math.PI*hz*i/48000);}return 2*Math.hypot(s,c)/n;}
function tc(frame){return `00:00:${String(Math.floor(frame/30)).padStart(2,"0")}:${String(frame%30).padStart(2,"0")}`;}
try{
 const sources=[];
 for(const [name,color,hz] of [["red","red",330],["blue","blue",550]]){
  const path=join(root,`${name}.mp4`);sources.push(path);
  run(ffmpeg,["-v","error","-f","lavfi","-i",`color=${color}:s=320x180:r=30:d=4`,"-f","lavfi","-i",`sine=frequency=${hz}:sample_rate=48000:duration=4`,"-c:v","libx264","-threads","2","-pix_fmt","yuv420p","-c:a","aac","-shortest",path]);
 }
 const app=await electron.launch({args:["--use-angle=swiftshader",resolve("out-v4/main/index.js")],env:{...process.env,AIVORA_V4_USER_DATA:profile,AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe},timeout:60000});
 try{
  const page=await app.firstWindow();page.setDefaultTimeout(60000);
  const stage=name=>page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:new RegExp(name)}).click();
  const status=text=>page.getByRole("status").filter({hasText:text}).waitFor({timeout:180000});
  await page.getByRole("textbox",{name:"新工程剧名"}).fill("单一播放头真实声画");await page.getByRole("combobox",{name:"输出画幅"}).selectOption("360");await page.getByRole("button",{name:"创建空工程"}).click();
  await page.getByRole("textbox",{name:"剧本原文"}).fill("阿宁：你好。\n她走到窗边。");await page.getByRole("button",{name:"保存剧本",exact:true}).click();await status("保存剧本完成");await page.getByRole("button",{name:"确认故事节拍"}).click();await status("确认故事节拍完成");
  await stage("角色场景");await app.evaluate(({dialog},files)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:files});},sources);await page.getByRole("button",{name:"导入视频",exact:true}).click();await status("导入视频完成");
  await stage("分镜");await page.getByRole("button",{name:"生成本地导演计划"}).click();await status("生成本地导演计划完成");await page.getByRole("button",{name:"采用导演计划",exact:true}).click();await status("采用导演计划完成");
  for(const [name,file] of [["对白","red.mp4"],["动作","blue.mp4"]]){await page.getByRole("combobox",{name:`${name} 采用视频`}).selectOption({label:file});await status("采用镜头完成");}
  await stage("剪辑");
  const currentFrame=()=>page.getByTestId("current-frame").getAttribute("data-frame").then(Number);
  const player=page.locator('video[aria-label="整集真实视频预览"]');
  const play=()=>page.getByRole("button",{name:"播放",exact:true});
  const pause=()=>page.getByRole("button",{name:"暂停",exact:true});
  const locate=async frame=>{const code=page.getByRole("textbox",{name:"主时间码（非丢帧）"});await code.fill(tc(frame));await code.press("Enter");await page.waitForFunction(f=>{const im=document.querySelector('img[alt="实际解码预览帧"]');return im?.complete&&im.naturalWidth===640&&im.getAttribute("data-frame")===String(f);},frame);};
  await locate(135);assert.equal(await currentFrame(),135);
  await page.getByRole("button",{name:"预览整集"}).click();await status("整集预览完成");await player.waitFor();
  await page.waitForFunction(()=>{const v=document.querySelector('video[aria-label="整集真实视频预览"]');return v?.readyState>=2&&!v.seeking&&v.paused&&Math.abs(v.currentTime-4.5)<0.02;});
  assert.equal(await currentFrame(),135);await player.screenshot({path:join(evidence,"start-at-blue.png")});
  const color=run(ffmpeg,["-v","error","-i",join(evidence,"start-at-blue.png"),"-vf","scale=1:1","-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"],true);assert.ok(color[2]>color[0]+80,"actual screenshot is second source, not frame zero");
  const session=(await readdir(profile)).find(name=>name.startsWith("preview-session-"));const cache=join(profile,session);const movies=(await readdir(cache)).filter(name=>name.endsWith(".mp4"));assert.equal(movies.length,1);
  const movie=join(cache,movies[0]);assert.ok(tone(movie,4.5,550)>.02&&tone(movie,4.5,330)<.005,"actual movie audio corresponds to blue shot");
  await play().click();await page.waitForFunction(()=>Number(document.querySelector('[data-testid="current-frame"]')?.getAttribute("data-frame"))>141);await pause().click();await play().waitFor();const paused=await currentFrame();assert.ok(paused>=142);
  const time=await player.evaluate(v=>v.currentTime);assert.ok(Math.abs(time-paused/30)<0.15,"presented master frame tracks actual native media clock");
  // More than the protocol's original 24-frame cache limit. The whole film must
  // stay reusable, not silently disappear after multiple exact seeks.
  for(let f=10;f<35;f++)await locate(f);
  await locate(60);await play().click();await pause().waitFor();await page.waitForFunction(()=>Number(document.querySelector('[data-testid="current-frame"]')?.getAttribute("data-frame"))>=64);await pause().click();
  assert.equal((await readdir(cache)).filter(name=>name.endsWith(".mp4")).length,1,"exact seeks reuse same retained movie");
  const stageButton=page.getByRole("button",{name:"3D 代理",exact:true});await stageButton.click();const stageFrame=await currentFrame();await page.waitForTimeout(350);assert.equal(await currentFrame(),stageFrame,"removed video cannot advance stage playback head");
  await page.getByRole("button",{name:"实际视频",exact:true}).click();await locate(92);await page.getByRole("button",{name:"后一帧"}).click();await page.waitForFunction(()=>document.querySelector('img[alt="实际解码预览帧"]')?.getAttribute("data-frame")==="93");
  await page.screenshot({path:join(evidence,"exact-after-play.png")});await writeFile(join(evidence,"evidence.json"),JSON.stringify({frame:135,paused,time,stageFrame,resumedExactFrame:93,movieCount:1,actualTone:550},null,2));
  console.log(JSON.stringify({ok:true,initialFrame:135,paused,stageFrame,cacheRetained:true}));
 }finally{await app.close();}
}finally{await rm(root,{recursive:true,force:true});}
