// Optional fixed synthetic-media benchmark; run on a freshly built target-machine app.
// No rate threshold is enforced. Exact decoded frame identity is mandatory.
import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir, cpus, totalmem, platform, arch, release } from "node:os";
import { join, resolve, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { _electron as electron } from "playwright-core";

const root=await mkdtemp(join(tmpdir(),"aivora-v4-bench-"));
const evidence=resolve("artifacts/v4-benchmark");
await mkdir(evidence,{recursive:true});
const evidencePath=join(evidence,`seek-${Date.now()}.json`);
const profile=join(root,"profile");
const ffmpeg=process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobe=process.env.AIVORA_V4_FFPROBE||"ffprobe";
const fps=30,clipFrames=225,width=160,height=90;
const rates=Array.from({length:8},(_,i)=>i%3===0?{num:30,den:1}:i%3===1?{num:24000,den:1001}:{num:30000,den:1001});
const sourceFrames=rate=>Math.ceil(clipFrames*rate.num/(fps*rate.den));
const script="阿宁：你好。\n拿起钥匙。\n阿宁：我来了。\n向门口走。\n阿宁：等等。\n放下钥匙。\n阿宁：再见。\n转身离开。";
const frameTargets=[112,224,225,449,450,674,675,899,900,1124,1125,1349,1350,1574,1575,1799];
const report={version:1,fixture:{durationSeconds:60,outputRate:{num:fps,den:1},shotFrames:clipFrames,shots:8,sourceWidth:width,sourceHeight:height,sourceRates:rates},
 definitions:{cold:"First seek to each selected frame in a fresh application profile; OS cache is not evicted and source ingest already occurred.",
 warm:"Second seek pass to the same source frames with the same app; no assumed cache hit.",
 feedback:"Driver instant before Enter to observed master frame readout; includes Playwright polling/IPC overhead, not a hardware input timestamp.",
 settled:"Driver instant before Enter to complete actual preview image at the requested frame; independent PNG byte decoding excluded from measured latency.",
 playback:"Real browser presented metadata/readout and dropped frame counter where supported; not a claim of exact per-frame playback pixel validation.",
 metrics:"Electron app.getAppMetrics() snapshots (may omit FFmpeg child processes); Node driver CPU includes test decoding, not app-only CPU.",
 limits:"No performance threshold, no cross-machine equivalence, synthetic small source 160x90 -> 640x360 output."},rows:[],samples:[],status:"running"};
function run(bin,args,input,raw=false){
 const result=spawnSync(bin,args,{input,encoding:raw?null:"utf8",windowsHide:true,timeout:180000,maxBuffer:32*1024*1024});
 if(result.status!==0)throw Error(`${bin}: ${result.error??result.stderr??result.status}`);
 return result.stdout;
}
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
async function files(dir){
 const result=[];
 for(const item of await readdir(dir,{withFileTypes:true})) {
  const p=join(dir,item.name);
  if(item.isDirectory())result.push(...await files(p));
  else if(item.isFile())result.push({path:relative(resolve("."),p).replaceAll("\\","/"),sha256:sha(await readFile(p))});
 }
 return result.sort((a,b)=>a.path.localeCompare(b.path));
}
function syntheticFrames(shot,rate){
 const count=sourceFrames(rate),frames=Buffer.alloc(width*height*3*count);
 for(let f=0;f<count;f++){
  const code=shot*256+f+1;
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
function expected(frame){const shot=Math.floor(frame/clipFrames),local=frame%clipFrames,rate=rates[shot];
 const source=Math.floor(local*rate.num/(fps*rate.den));return {shot,source,code:shot*256+source+1};}
function distribution(values) {
 const sorted=[...values].sort((a,b)=>a-b);
 return {count:sorted.length,p50Ms:sorted[Math.ceil(sorted.length*.5)-1],p95Ms:sorted[Math.ceil(sorted.length*.95)-1],minMs:sorted[0],maxMs:sorted.at(-1)};
}
try{
 report.build={gitCommit:run("git",["rev-parse","HEAD"]).trim(),gitTree:run("git",["rev-parse","HEAD^{tree}"]).trim(),
  trackedChanges:run("git",["status","--short","--untracked-files=no"]).trim(),
  scriptSha256:sha(await readFile(new URL(import.meta.url))),bundles:await files(resolve("out-v4")),
  node:process.version,ffmpeg:run(ffmpeg,["-version"]).split("\n")[0],ffprobe:run(ffprobe,["-version"]).split("\n")[0]};
 report.machine={platform:platform(),arch:arch(),release:release(),cpu:cpus()[0]?.model??null,logicalCpus:cpus().length,totalMemoryBytes:totalmem()};
 const sources=[],sourceEvidence=[];
 for(let shot=0;shot<8;shot++){
  const rate=rates[shot],path=join(root,`bench-shot-${shot+1}.mp4`);
  run(ffmpeg,["-v","error","-f","rawvideo","-pix_fmt","rgb24","-s",`${width}x${height}`,"-r",`${rate.num}/${rate.den}`,"-i","-","-an","-c:v","libx264","-threads","2","-pix_fmt","yuv420p",path],syntheticFrames(shot,rate));
  const probe=JSON.parse(run(ffprobe,["-v","error","-count_frames","-select_streams","v:0","-show_streams","-of","json",path])).streams[0];
  sourceEvidence.push({name:`bench-shot-${shot+1}.mp4`,sha256:sha(await readFile(path)),frames:Number(probe.nb_read_frames),rate:probe.avg_frame_rate});
  assert.equal(Number(probe.nb_read_frames),sourceFrames(rate));sources.push(path);
 }
 report.fixture.sources=sourceEvidence;
 const app=await electron.launch({args:["--use-angle=swiftshader",resolve("out-v4/main/index.js")],env:{...process.env,AIVORA_V4_USER_DATA:profile,AIVORA_V4_FFMPEG:ffmpeg,AIVORA_V4_FFPROBE:ffprobe},timeout:60000});
 let closed=false;
 try{
  report.build.electron=await app.evaluate(()=>process.versions.electron);
  const page=await app.firstWindow();page.setDefaultTimeout(60000);
  const stage=name=>page.getByRole("navigation",{name:"制作阶段"}).getByRole("button",{name:new RegExp(name)}).click();
  const status=text=>page.getByRole("status").filter({hasText:text}).waitFor({timeout:180000});
  const choose=paths=>app.evaluate(({dialog},paths)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:paths});},paths);
  await page.getByRole("textbox",{name:"新工程剧名"}).fill("60 秒合成媒体性能验证");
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
  await stage("分镜");await page.getByRole("button",{name:"生成本地导演计划"}).click();await status("生成本地导演计划完成");
  await page.getByRole("button",{name:"采用导演计划",exact:true}).click();await status("采用导演计划完成");
  const selects=page.getByRole("combobox",{name:/采用视频/});assert.equal(await selects.count(),8);
  for(let i=0;i<8;i++){await selects.nth(i).selectOption({label:`bench-shot-${i+1}.mp4`});await status("采用镜头完成");}
  await stage("剪辑");assert.equal(await page.getByTestId("timeline-clips").getByRole("button").count(),8);
  const code=page.getByRole("textbox",{name:"主时间码（非丢帧）"});
  const frameLabel=page.getByTestId("current-frame");
  assert.match(await frameLabel.innerText(),/1800 帧/);
  report.fixture.presentation=(await frameLabel.innerText());
  await page.getByRole("button",{name:"实际视频",exact:true}).click();
  await page.getByRole("img",{name:"实际解码预览帧"}).waitFor();
  const session=(await readdir(profile)).find(name=>name.startsWith("preview-session-"));
  assert.ok(session);const cache=join(profile,session);
  const metrics=async(label)=>{
   let value=null,error=null;
   try {value=await app.evaluate(({app})=>app.getAppMetrics().map(({pid,type,cpu,memory})=>({pid,type,cpu,memory})));} catch(reason){error=String(reason);}
   report.samples.push({label,appMetrics:value,error,driverRssBytes:process.memoryUsage().rss,driverCpuMicros:process.cpuUsage()});
  };
  for(const pass of ["cold","warm"]){
   await metrics(`${pass}-begin`);
   for(const frame of frameTargets){
    const previous=new Set(await readdir(cache));
    await code.fill(tc(frame));
    const started=performance.now();
    await code.press("Enter");
    await page.waitForFunction(f=>document.querySelector('[data-testid="current-frame"]')?.getAttribute("data-frame")===String(f),frame);
    const feedbackMs=performance.now()-started;
    await page.waitForFunction(f=>{const img=document.querySelector('img[alt="实际解码预览帧"]');return img?.complete&&img.naturalWidth===640&&img.getAttribute("data-frame")===String(f);},frame);
    const settledMs=performance.now()-started;
    const added=(await readdir(cache)).filter(name=>name.endsWith(".png")&&!previous.has(name));
    assert.equal(added.length,1,"unique newly decoded preview file");
    const actual=decodeMarker(join(cache,added[0])),wanted=expected(frame);
    const presentedFrame=Number(await page.getByRole("img",{name:"实际解码预览帧"}).getAttribute("data-frame"));
    report.rows.push({pass,requestedFrame:frame,presentedFrame,expectedShot:wanted.shot,expectedSourceFrame:wanted.source,
      expectedMarker:wanted.code,actualMarker:actual,feedbackMs,settledMs});
    assert.equal(presentedFrame,frame);assert.equal(actual,wanted.code,"decoded frame identity");
   }
   await metrics(`${pass}-end`);
  }
  report.summary=Object.fromEntries(["cold","warm"].map(pass=>{const rows=report.rows.filter(row=>row.pass===pass);return [pass,{feedback:distribution(rows.map(row=>row.feedbackMs)),settled:distribution(rows.map(row=>row.settledMs))}];}));
  // Actual playback observation, separate from settled seek measurement. No exact pixel
  // proof is claimed here; collect presented browser metadata and frame quality only.
  await code.fill(tc(900));await code.press("Enter");
  await page.waitForFunction(()=>{const img=document.querySelector('img[alt="实际解码预览帧"]');return img?.complete&&img.getAttribute("data-frame")==="900";});
  await page.getByRole("button",{name:"预览整集"}).click();await status("整集预览完成");
  const player=page.locator('video[aria-label="整集真实视频预览"]');await player.waitFor();
  await page.getByRole("button",{name:"播放",exact:true}).waitFor();
  await page.getByRole("button",{name:"播放",exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('video[aria-label="整集真实视频预览"]')?.paused===false);
  await metrics("playback-begin");
  const observation=await player.evaluate(v=>new Promise(done=>{
    const records=[];const start=performance.now();let token=0;
    const finish=()=>{v.cancelVideoFrameCallback(token);done({records,quality:typeof v.getVideoPlaybackQuality==="function"?v.getVideoPlaybackQuality().toJSON?.()??{
      totalVideoFrames:v.getVideoPlaybackQuality().totalVideoFrames,droppedVideoFrames:v.getVideoPlaybackQuality().droppedVideoFrames}:null,
      observedMs:performance.now()-start});};
    const timeout=setTimeout(finish,1400);
    const record=(_now,meta)=>{records.push({mediaTime:meta.mediaTime,presentedFrames:meta.presentedFrames,
      readout:Number(document.querySelector('[data-testid="current-frame"]')?.getAttribute("data-frame"))});
      if(performance.now()-start>=1000){clearTimeout(timeout);finish();}else token=v.requestVideoFrameCallback(record);};
    token=v.requestVideoFrameCallback(record);
  }));
  report.playback={requestedStartFrame:900,...observation};await metrics("playback-end");
  await app.close();closed=true;report.status="pass";
 }finally{if(!closed)await app.close().catch(()=>{});}
}catch(error){report.status="fail";report.error=String(error?.stack??error);throw error;}
finally{await writeFile(evidencePath,JSON.stringify(report,null,2));console.log(JSON.stringify({status:report.status,report:evidencePath,summary:report.summary}));await rm(root,{recursive:true,force:true});}
